/**
 * MembershipService: organizations, organizer access to events, the event
 * lifecycle (create, archive, delete) and event teams.
 *
 * Access rule (checked server-side on every organizer call):
 *   organization owner  → every event of that organization (role "owner")
 *   event membership    → that event only (role "organizer")
 * This is multi-event access control inside one installation, not
 * multi-tenant isolation (shared database, shared operator).
 */
import { Context, Effect, Layer, type Schema } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { type DomainError, fail } from '../../domain/errors';
import type { CreateEventInput } from '../../domain/inputs';
import type { Phase } from '../../domain/phases';
import { isValidTimeZone } from '../../domain/time';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { OrganizerActor } from './structure.server';

export type EventRole = 'owner' | 'organizer';

export interface OrganizationDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: 'owner' | 'member';
}

export interface EventSummaryDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly phase: Phase;
  readonly startsOn: string;
  readonly archived: boolean;
  readonly version: number;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly role: EventRole;
  readonly participants: number;
  readonly submissions: number;
}

export interface MemberDto {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly role: EventRole;
}

const summaryQuery = `
  SELECT e.id, e.slug, e.name, e.phase, e.starts_on::text AS starts_on, e.archived_at IS NOT NULL AS archived,
    e.version, e.organization_id, o.name AS organization_name,
    CASE WHEN om.role = 'owner' THEN 'owner' ELSE 'organizer' END AS role,
    (SELECT count(*)::int FROM mvp.participant p WHERE p.event_id = e.id) AS participants,
    (SELECT count(*)::int FROM mvp.preference_submission s WHERE s.event_id = e.id) AS submissions
  FROM mvp.event e
  JOIN mvp.organization o ON o.id = e.organization_id
  LEFT JOIN mvp.org_membership om ON om.organization_id = e.organization_id AND om.user_id = $user
  LEFT JOIN mvp.staff_membership sm ON sm.event_id = e.id AND sm.user_id = $user
  WHERE (om.role = 'owner' OR sm.user_id IS NOT NULL)`;

export class MembershipService extends Context.Service<
  MembershipService,
  {
    organizations(userId: string): Effect.Effect<ReadonlyArray<OrganizationDto>>;
    events(userId: string): Effect.Effect<ReadonlyArray<EventSummaryDto>>;
    /** Event summary by slug, or not-found when absent or not accessible (no existence leak). */
    eventBySlug(userId: string, slug: string): Effect.Effect<EventSummaryDto, DomainError>;
    access(userId: string, eventId: string): Effect.Effect<EventRole | null>;
    createEvent(
      userId: string,
      input: Schema.Schema.Type<typeof CreateEventInput>,
    ): Effect.Effect<EventSummaryDto, DomainError>;
    setArchived(
      actor: OrganizerActor,
      version: number,
      archived: boolean,
    ): Effect.Effect<void, DomainError>;
    deleteEvent(actor: OrganizerActor, confirmSlug: string): Effect.Effect<void, DomainError>;
    team(eventId: string): Effect.Effect<ReadonlyArray<MemberDto>>;
    addMember(actor: OrganizerActor, email: string): Effect.Effect<MemberDto, DomainError>;
    removeMember(actor: OrganizerActor, userId: string): Effect.Effect<void, DomainError>;
  }
>()('forumkit/mvp/MembershipService') {
  static readonly layer = Layer.effect(
    MembershipService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const summaries = (userId: string, extra: string, params: ReadonlyArray<string>) => {
        // $user is bound as the first parameter; `extra` only uses $2…
        const text = `${summaryQuery.replaceAll('$user', '$1')} ${extra} ORDER BY e.archived_at IS NOT NULL, e.starts_on DESC, e.name`;
        return sql.unsafe<EventSummaryDto>(text, [userId, ...params]);
      };

      const organizations = (userId: string) =>
        sql<OrganizationDto>`SELECT o.id, o.slug, o.name, m.role FROM mvp.organization o
          JOIN mvp.org_membership m ON m.organization_id = o.id AND m.user_id = ${userId}
          ORDER BY o.name`.pipe(Effect.orDie);

      const events = (userId: string) => summaries(userId, '', []).pipe(Effect.orDie);

      const eventBySlug = (userId: string, slug: string) =>
        summaries(userId, 'AND e.slug = $2', [slug]).pipe(
          Effect.orDie,
          Effect.flatMap((rows) =>
            rows[0] ? Effect.succeed(rows[0]) : Effect.fail(fail.notFound('Veranstaltung')),
          ),
        );

      const access = (userId: string, eventId: string) =>
        summaries(userId, 'AND e.id = $2', [eventId]).pipe(
          Effect.map((rows) => rows[0]?.role ?? null),
          Effect.orDie,
        );

      const createEvent = (userId: string, input: Schema.Schema.Type<typeof CreateEventInput>) =>
        Effect.gen(function* () {
          if (!isValidTimeZone(input.timeZone))
            return yield* Effect.fail(fail.invalid('Unbekannte Zeitzone.'));
          const member = yield* sql<{ role: string }>`SELECT role FROM mvp.org_membership
            WHERE organization_id = ${input.organizationId} AND user_id = ${userId}`;
          if (!member[0]) return yield* Effect.fail(fail.forbidden());
          const taken = yield* sql<{
            n: number;
          }>`SELECT count(*)::int AS n FROM mvp.event WHERE slug = ${input.slug}`;
          if ((taken[0]?.n ?? 0) > 0)
            return yield* Effect.fail(fail.conflict('Diese Adresse ist bereits vergeben.'));
          const rows = yield* sql<{ id: string }>`
            INSERT INTO mvp.event (organization_id, slug, name, time_zone, starts_on, ends_on)
            VALUES (${input.organizationId}, ${input.slug}, ${input.name}, ${input.timeZone},
              ${input.startsOn}::date, ${input.startsOn}::date) RETURNING id`;
          const id = rows[0]?.id ?? '';
          yield* sql`INSERT INTO mvp.staff_membership (event_id, user_id, role) VALUES (${id}, ${userId}, 'organizer')`;
          yield* audit(sql, id, `user:${userId}`, 'event.created');
          return yield* eventBySlug(userId, input.slug);
        }).pipe(sql.withTransaction, mapSqlError());

      const setArchived = (actor: OrganizerActor, version: number, archived: boolean) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.version !== version) return yield* Effect.fail(fail.stale());
          yield* sql`UPDATE mvp.event SET archived_at = ${archived ? sql.literal('now()') : null},
            version = version + 1, updated_at = now() WHERE id = ${actor.eventId}`;
          yield* audit(
            sql,
            actor.eventId,
            `user:${actor.userId}`,
            archived ? 'event.archived' : 'event.restored',
          );
        }).pipe(sql.withTransaction, mapSqlError());

      const deleteEvent = (actor: OrganizerActor, confirmSlug: string) =>
        Effect.gen(function* () {
          if (actor.role !== 'owner') return yield* Effect.fail(fail.forbidden());
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (!event.archivedAt) {
            return yield* Effect.fail(
              fail.phase('Archiviere die Veranstaltung, bevor du sie endgültig löschst.'),
            );
          }
          if (confirmSlug !== event.slug) {
            return yield* Effect.fail(
              fail.invalid('Die Bestätigung stimmt nicht mit der Adresse überein.'),
            );
          }
          // Children first: sibling foreign keys use RESTRICT.
          const id = actor.eventId;
          yield* sql`DELETE FROM mvp.admission WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.assignment WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.allocation_run WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.preference_submission WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.participant WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.session WHERE event_id = ${id}`;
          yield* sql`DELETE FROM mvp.event WHERE id = ${id}`;
          yield* audit(sql, null, `user:${actor.userId}`, 'event.deleted');
        }).pipe(sql.withTransaction, mapSqlError());

      const team = (eventId: string) =>
        sql<MemberDto>`
          SELECT u.id AS user_id, u.name, u.email, 'owner' AS role FROM mvp.event e
          JOIN mvp.org_membership m ON m.organization_id = e.organization_id AND m.role = 'owner'
          JOIN auth."user" u ON u.id = m.user_id WHERE e.id = ${eventId}
          UNION
          SELECT u.id, u.name, u.email, 'organizer' FROM mvp.staff_membership s
          JOIN auth."user" u ON u.id = s.user_id
          JOIN mvp.event e ON e.id = s.event_id
          WHERE s.event_id = ${eventId} AND NOT EXISTS (
            SELECT 1 FROM mvp.org_membership m WHERE m.organization_id = e.organization_id
              AND m.user_id = s.user_id AND m.role = 'owner')
          ORDER BY role DESC, name`.pipe(Effect.orDie);

      const addMember = (actor: OrganizerActor, email: string) =>
        Effect.gen(function* () {
          if (actor.role !== 'owner') return yield* Effect.fail(fail.forbidden());
          const event = yield* loadEvent(sql, actor.eventId, true);
          const users = yield* sql<{ id: string; name: string; email: string }>`
            SELECT id, name, email FROM auth."user" WHERE lower(email) = lower(${email})`;
          const user = users[0];
          // Accounts are created by an administrator (signup is disabled).
          if (!user) {
            return yield* Effect.fail(
              fail.notFound('Konto (Konten legt die Administration an; Registrierung ist aus)'),
            );
          }
          yield* sql`INSERT INTO mvp.org_membership (organization_id, user_id, role)
            VALUES (${event.organizationId}, ${user.id}, 'member') ON CONFLICT DO NOTHING`;
          yield* sql`INSERT INTO mvp.staff_membership (event_id, user_id, role)
            VALUES (${actor.eventId}, ${user.id}, 'organizer') ON CONFLICT DO NOTHING`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'team.member.added');
          return {
            userId: user.id,
            name: user.name,
            email: user.email,
            role: 'organizer',
          } satisfies MemberDto;
        }).pipe(sql.withTransaction, mapSqlError());

      const removeMember = (actor: OrganizerActor, userId: string) =>
        Effect.gen(function* () {
          if (actor.role !== 'owner') return yield* Effect.fail(fail.forbidden());
          if (userId === actor.userId) {
            return yield* Effect.fail(fail.invalid('Du kannst dich nicht selbst entfernen.'));
          }
          const rows = yield* sql<{ userId: string }>`DELETE FROM mvp.staff_membership
            WHERE event_id = ${actor.eventId} AND user_id = ${userId} RETURNING user_id`;
          if (rows.length === 0) return yield* Effect.fail(fail.notFound('Mitglied'));
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'team.member.removed');
        }).pipe(sql.withTransaction, mapSqlError());

      return MembershipService.of({
        organizations,
        events,
        eventBySlug,
        access,
        createEvent,
        setArchived,
        deleteEvent,
        team,
        addMember,
        removeMember,
      });
    }),
  );
}
