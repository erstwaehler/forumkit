/**
 * AdmissionService: participant schedule and QR pass after publication, and
 * transactional, idempotent check-in.
 *
 * Demo re-entry semantics: a participant is admitted once ("entry"). Further
 * scans report "already admitted" unless an organizer has granted one manual
 * re-entry, which the next scan consumes ("reentry"). No identity verification
 * beyond the ticket, no biometrics, no movement tracking.
 */
import { Context, Effect, Layer, type Redacted } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { groupCode, normalizeTicketInput, TICKET_QR_PREFIX } from '../../domain/codes';
import { type DomainError, fail } from '../../domain/errors';
import { scheduleVisible } from '../../domain/phases';
import { deriveTicketCode, secretDigest } from '../crypto.server';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { ParticipantActor, StaffActor } from './access.server';
import type { OrganizerActor } from './structure.server';

export interface ScheduleItem {
  readonly kind: 'session' | 'market';
  readonly startsAt: string;
  readonly endsAt: string;
  readonly slotLabel: string;
  readonly title: string;
  readonly location: string;
}

export interface ScheduleView {
  readonly published: boolean;
  readonly eventName: string;
  readonly timeZone: string;
  readonly startsOn: string;
  readonly participantLabel: string;
  readonly items: ReadonlyArray<ScheduleItem>;
}

export interface PassView {
  readonly available: boolean;
  readonly eventName: string;
  readonly participantLabel: string;
  readonly qrPayload: string | null;
  readonly displayCode: string | null;
  readonly admitted: boolean;
}

export type ScanStatus =
  | 'admitted'
  | 'reentry'
  | 'already_admitted'
  | 'invalid'
  | 'revoked'
  | 'wrong_event'
  | 'not_open';

export interface ScanResult {
  readonly status: ScanStatus;
  /** Minimal information for the door: synthetic label and first room only. */
  readonly participant: {
    readonly label: string;
    readonly schoolCode: string;
    readonly firstRoom: string | null;
  } | null;
  readonly admittedAt: string | null;
}

/** Info Point search hit: never preferences; names only when the event collects them. */
export interface InfoHit {
  readonly participantId: string;
  readonly ref: string;
  readonly name: string | null;
  readonly schoolName: string;
}

export interface InfoDetail extends InfoHit {
  readonly published: boolean;
  readonly timeZone: string;
  readonly items: ReadonlyArray<ScheduleItem>;
  readonly pass: 'active' | 'revoked' | 'none';
  readonly admittedAt: string | null;
}

export interface AdmissionOverview {
  readonly participants: number;
  readonly admitted: number;
  readonly reentries: number;
  readonly openGrants: number;
  readonly bySchool: ReadonlyArray<{
    readonly code: string;
    readonly participants: number;
    readonly admitted: number;
  }>;
}

export interface AdmissionLookup {
  readonly participantId: string;
  readonly ref: string;
  readonly label: string;
  readonly schoolCode: string;
  readonly ticket: 'active' | 'revoked' | 'none';
  readonly admissions: ReadonlyArray<{
    readonly kind: 'entry' | 'reentry';
    readonly method: string;
    readonly at: string;
  }>;
  readonly openGrant: boolean;
}

export class AdmissionService extends Context.Service<
  AdmissionService,
  {
    schedule(actor: ParticipantActor): Effect.Effect<ScheduleView, DomainError>;
    pass(
      actor: ParticipantActor,
      secret: Redacted.Redacted<string>,
    ): Effect.Effect<PassView, DomainError>;
    infoSearch(
      actor: StaffActor,
      mode: 'ref' | 'school' | 'name',
      query: string,
    ): Effect.Effect<{ hits: ReadonlyArray<InfoHit>; truncated: boolean }, DomainError>;
    infoDetail(actor: StaffActor, participantId: string): Effect.Effect<InfoDetail, DomainError>;
    scan(
      actor: StaffActor,
      rawCode: string,
      method: 'qr' | 'manual',
    ): Effect.Effect<ScanResult, DomainError>;
    overview(eventId: string): Effect.Effect<AdmissionOverview, DomainError>;
    lookup(eventId: string, ref: string): Effect.Effect<AdmissionLookup, DomainError>;
    grantReentry(actor: OrganizerActor, ref: string): Effect.Effect<void, DomainError>;
    revokeTicket(actor: OrganizerActor, ref: string): Effect.Effect<void, DomainError>;
    admitManually(actor: OrganizerActor, ref: string): Effect.Effect<ScanResult, DomainError>;
  }
>()('forumkit/mvp/AdmissionService') {
  static readonly layer = Layer.effect(
    AdmissionService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const participantInfo = (eventId: string, participantId: string) =>
        sql<{ label: string; schoolCode: string }>`
          SELECT coalesce(p.display_label, p.ref) AS label, s.code AS school_code
          FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
          WHERE p.id = ${participantId} AND p.event_id = ${eventId}`.pipe(
          Effect.map((rows) => rows[0]),
        );

      const scheduleItems = (
        eventId: string,
        participantId: string,
        market: { name: string; location: string },
      ) =>
        Effect.gen(function* () {
          const sessions = yield* sql<{
            startsAt: Date;
            endsAt: Date;
            slotLabel: string;
            title: string;
            location: string;
          }>`
            SELECT s.starts_at, s.ends_at, s.label AS slot_label, t.title, r.name AS location
            FROM mvp.allocation_run run
            JOIN mvp.assignment a ON a.run_id = run.id
            JOIN mvp.run_session x ON x.run_id = a.run_id AND x.id = a.session_id
            JOIN mvp.time_slot s ON s.id = x.slot_id JOIN mvp.topic t ON t.id = x.topic_id
            JOIN mvp.room r ON r.id = x.room_id
            WHERE run.event_id = ${eventId} AND run.status = 'published' AND a.participant_id = ${participantId}`;
          const items: ScheduleItem[] = sessions.map((s) => ({
            kind: 'session',
            startsAt: s.startsAt.toISOString(),
            endsAt: s.endsAt.toISOString(),
            slotLabel: s.slotLabel,
            title: s.title,
            location: s.location,
          }));
          // The political market is visited in mixed school groups during the
          // participant's free slot(s); it is not bound to a school.
          const slots = yield* sql<{ startsAt: Date; endsAt: Date; label: string }>`
            SELECT starts_at, ends_at, label FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY starts_at`;
          for (const slot of slots) {
            const start = slot.startsAt.toISOString();
            if (items.some((i) => i.startsAt === start)) continue;
            items.push({
              kind: 'market',
              startsAt: start,
              endsAt: slot.endsAt.toISOString(),
              slotLabel: slot.label,
              title: market.name,
              location: market.location,
            });
          }
          return items.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        });

      const schedule = (actor: ParticipantActor) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          const info = yield* participantInfo(actor.eventId, actor.participantId);
          if (!info) return yield* Effect.fail(fail.unauthenticated());
          const published = scheduleVisible(event.phase);
          return {
            published,
            eventName: event.name,
            timeZone: event.timeZone,
            startsOn: event.startsOn,
            participantLabel: info.label,
            items: published
              ? yield* scheduleItems(actor.eventId, actor.participantId, {
                  name: event.marketName,
                  location: event.marketLocation,
                })
              : [],
          } satisfies ScheduleView;
        }).pipe(mapSqlError());

      const pass = (actor: ParticipantActor, secret: Redacted.Redacted<string>) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          const info = yield* participantInfo(actor.eventId, actor.participantId);
          if (!info) return yield* Effect.fail(fail.unauthenticated());
          if (!scheduleVisible(event.phase)) {
            return {
              available: false,
              eventName: event.name,
              participantLabel: info.label,
              qrPayload: null,
              displayCode: null,
              admitted: false,
            } satisfies PassView;
          }
          let ticketId = (yield* sql<{ id: string }>`SELECT id FROM mvp.ticket
            WHERE event_id = ${actor.eventId} AND participant_id = ${actor.participantId} AND revoked_at IS NULL`)[0]
            ?.id;
          if (!ticketId) {
            // The ticket id is generated first so the stored digest matches the derived code.
            const id = crypto.randomUUID();
            const code = deriveTicketCode(secret, id);
            const inserted = yield* sql<{
              id: string;
            }>`INSERT INTO mvp.ticket (id, event_id, participant_id, token_hash)
              VALUES (${id}, ${actor.eventId}, ${actor.participantId}, decode(${secretDigest('ticket', code)}, 'hex'))
              ON CONFLICT (event_id, participant_id) WHERE revoked_at IS NULL DO NOTHING RETURNING id`;
            ticketId =
              inserted[0]?.id ??
              (yield* sql<{
                id: string;
              }>`SELECT id FROM mvp.ticket WHERE event_id = ${actor.eventId}
                AND participant_id = ${actor.participantId} AND revoked_at IS NULL`)[0]?.id;
          }
          if (!ticketId) return yield* Effect.die(new Error('ticket creation failed'));
          const code = deriveTicketCode(secret, ticketId);
          const admitted =
            (yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.admission
            WHERE event_id = ${actor.eventId} AND participant_id = ${actor.participantId}`)[0]?.n ??
            0;
          return {
            available: true,
            eventName: event.name,
            participantLabel: info.label,
            qrPayload: `${TICKET_QR_PREFIX}${code}`,
            displayCode: groupCode(code, 5),
            admitted: admitted > 0,
          } satisfies PassView;
        }).pipe(mapSqlError());

      const firstRoom = (eventId: string, participantId: string) =>
        sql<{ room: string }>`SELECT r.name AS room FROM mvp.allocation_run run
          JOIN mvp.assignment a ON a.run_id = run.id JOIN mvp.run_session x ON x.run_id = a.run_id AND x.id = a.session_id
          JOIN mvp.room r ON r.id = x.room_id JOIN mvp.time_slot s ON s.id = x.slot_id
          WHERE run.event_id = ${eventId} AND run.status = 'published' AND a.participant_id = ${participantId}
          ORDER BY s.starts_at LIMIT 1`.pipe(Effect.map((rows) => rows[0]?.room ?? null));

      /** Shared admission core; caller holds the transaction. */
      const admit = (
        eventId: string,
        participantId: string,
        ticketId: string | null,
        method: 'qr' | 'manual',
        actorLabel: string,
      ) =>
        Effect.gen(function* () {
          const info = yield* participantInfo(eventId, participantId);
          const participant = info
            ? {
                label: info.label,
                schoolCode: info.schoolCode,
                firstRoom: yield* firstRoom(eventId, participantId),
              }
            : null;
          // Partial unique index makes concurrent duplicate first scans safe.
          const entry = yield* sql<{ admittedAt: Date }>`INSERT INTO mvp.admission
              (event_id, participant_id, ticket_id, kind, method, actor)
            VALUES (${eventId}, ${participantId}, ${ticketId}, 'entry', ${method}, ${actorLabel})
            ON CONFLICT (event_id, participant_id) WHERE kind = 'entry' DO NOTHING RETURNING admitted_at`;
          if (entry[0]) {
            return {
              status: 'admitted',
              participant,
              admittedAt: entry[0].admittedAt.toISOString(),
            } satisfies ScanResult;
          }
          const grant = yield* sql<{ id: string }>`UPDATE mvp.reentry_grant SET consumed_at = now()
            WHERE event_id = ${eventId} AND participant_id = ${participantId} AND consumed_at IS NULL RETURNING id`;
          if (grant[0]) {
            const re = yield* sql<{ admittedAt: Date }>`INSERT INTO mvp.admission
                (event_id, participant_id, ticket_id, kind, method, actor)
              VALUES (${eventId}, ${participantId}, ${ticketId}, 'reentry', ${method}, ${actorLabel}) RETURNING admitted_at`;
            return {
              status: 'reentry',
              participant,
              admittedAt: re[0]?.admittedAt.toISOString() ?? null,
            } satisfies ScanResult;
          }
          const first = (yield* sql<{ admittedAt: Date }>`SELECT admitted_at FROM mvp.admission
            WHERE event_id = ${eventId} AND participant_id = ${participantId} AND kind = 'entry'`)[0];
          return {
            status: 'already_admitted',
            participant,
            admittedAt: first?.admittedAt.toISOString() ?? null,
          } satisfies ScanResult;
        });

      const infoSearch = (actor: StaffActor, mode: 'ref' | 'school' | 'name', query: string) =>
        Effect.gen(function* () {
          if (actor.kind !== 'infopoint') return yield* Effect.fail(fail.forbidden());
          const event = yield* loadEvent(sql, actor.eventId);
          if (mode === 'name' && !event.collectNames) {
            return yield* Effect.fail(
              fail.invalid('Für diese Veranstaltung werden keine Namen erfasst.'),
            );
          }
          const q = query.trim();
          if (q.length < (mode === 'name' ? 2 : 1)) {
            return yield* Effect.fail(fail.invalid('Bitte gib einen Suchbegriff ein.'));
          }
          const like = `%${q.replaceAll(/[\\%_]/g, (m) => `\\${m}`)}%`;
          const condition =
            mode === 'ref'
              ? sql`upper(p.ref) = upper(${q})`
              : mode === 'school'
                ? sql`(upper(s.code) = upper(${q}) OR s.name ILIKE ${like})`
                : sql`p.display_label ILIKE ${like}`;
          const rows = yield* sql<{
            participantId: string;
            ref: string;
            name: string | null;
            schoolName: string;
          }>`SELECT p.id AS participant_id, p.ref, p.display_label AS name, s.name AS school_name
            FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            WHERE p.event_id = ${actor.eventId} AND ${condition}
            ORDER BY s.name, p.ref LIMIT 51`;
          yield* audit(sql, actor.eventId, `infopoint:${actor.sessionId}`, 'infopoint.search', {
            mode,
            hits: Math.min(rows.length, 50),
          });
          return {
            hits: rows
              .slice(0, 50)
              .map((r) => ({ ...r, name: event.collectNames ? r.name : null })),
            truncated: rows.length > 50,
          };
        }).pipe(mapSqlError());

      const infoDetail = (actor: StaffActor, participantId: string) =>
        Effect.gen(function* () {
          if (actor.kind !== 'infopoint') return yield* Effect.fail(fail.forbidden());
          const event = yield* loadEvent(sql, actor.eventId);
          const row = (yield* sql<{
            participantId: string;
            ref: string;
            name: string | null;
            schoolName: string;
          }>`SELECT p.id AS participant_id, p.ref, p.display_label AS name, s.name AS school_name
            FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            WHERE p.id = ${participantId} AND p.event_id = ${actor.eventId}`)[0];
          if (!row) return yield* Effect.fail(fail.notFound('Teilnehmende Person'));
          const published = scheduleVisible(event.phase);
          const tickets = yield* sql<{ revoked: boolean }>`SELECT revoked_at IS NOT NULL AS revoked
            FROM mvp.ticket WHERE participant_id = ${row.participantId}`;
          const entry = (yield* sql<{ admittedAt: Date }>`SELECT admitted_at FROM mvp.admission
            WHERE participant_id = ${row.participantId} AND kind = 'entry'`)[0];
          return {
            ...row,
            name: event.collectNames ? row.name : null,
            published,
            timeZone: event.timeZone,
            items: published
              ? yield* scheduleItems(actor.eventId, row.participantId, {
                  name: event.marketName,
                  location: event.marketLocation,
                })
              : [],
            pass: tickets.some((t) => !t.revoked)
              ? 'active'
              : tickets.length > 0
                ? 'revoked'
                : 'none',
            admittedAt: entry?.admittedAt.toISOString() ?? null,
          } satisfies InfoDetail;
        }).pipe(mapSqlError());

      const scan = (actor: StaffActor, rawCode: string, method: 'qr' | 'manual') =>
        Effect.gen(function* () {
          if (actor.kind !== 'scanner') return yield* Effect.fail(fail.forbidden());
          const event = yield* loadEvent(sql, actor.eventId);
          if (event.phase !== 'admission') {
            return { status: 'not_open', participant: null, admittedAt: null } satisfies ScanResult;
          }
          const code = normalizeTicketInput(rawCode);
          if (!code)
            return { status: 'invalid', participant: null, admittedAt: null } satisfies ScanResult;
          const ticket = (yield* sql<{
            id: string;
            eventId: string;
            participantId: string;
            revoked: boolean;
          }>`
            SELECT id, event_id, participant_id, revoked_at IS NOT NULL AS revoked FROM mvp.ticket
            WHERE token_hash = decode(${secretDigest('ticket', code)}, 'hex')`)[0];
          if (!ticket)
            return { status: 'invalid', participant: null, admittedAt: null } satisfies ScanResult;
          // Wrong event: do not disclose anything about the other event's participant.
          if (ticket.eventId !== actor.eventId) {
            return {
              status: 'wrong_event',
              participant: null,
              admittedAt: null,
            } satisfies ScanResult;
          }
          if (ticket.revoked)
            return { status: 'revoked', participant: null, admittedAt: null } satisfies ScanResult;
          const result = yield* admit(
            actor.eventId,
            ticket.participantId,
            ticket.id,
            method,
            `scanner:${actor.sessionId}`,
          );
          yield* audit(
            sql,
            actor.eventId,
            `scanner:${actor.sessionId}`,
            `admission.${result.status}`,
            { method },
          );
          return result;
        }).pipe(sql.withTransaction, mapSqlError());

      const overview = (eventId: string) =>
        Effect.gen(function* () {
          const totals = (yield* sql<{
            participants: number;
            admitted: number;
            reentries: number;
            openGrants: number;
          }>`SELECT
            (SELECT count(*)::int FROM mvp.participant WHERE event_id = ${eventId}) AS participants,
            (SELECT count(*)::int FROM mvp.admission WHERE event_id = ${eventId} AND kind = 'entry') AS admitted,
            (SELECT count(*)::int FROM mvp.admission WHERE event_id = ${eventId} AND kind = 'reentry') AS reentries,
            (SELECT count(*)::int FROM mvp.reentry_grant WHERE event_id = ${eventId} AND consumed_at IS NULL) AS open_grants`)[0];
          const bySchool = yield* sql<{ code: string; participants: number; admitted: number }>`
            SELECT s.code, count(p.id)::int AS participants, count(a.id)::int AS admitted
            FROM mvp.school s LEFT JOIN mvp.participant p ON p.school_id = s.id
            LEFT JOIN mvp.admission a ON a.participant_id = p.id AND a.kind = 'entry'
            WHERE s.event_id = ${eventId} GROUP BY s.code ORDER BY s.code`;
          return {
            participants: totals?.participants ?? 0,
            admitted: totals?.admitted ?? 0,
            reentries: totals?.reentries ?? 0,
            openGrants: totals?.openGrants ?? 0,
            bySchool,
          } satisfies AdmissionOverview;
        }).pipe(mapSqlError());

      const findByRef = (eventId: string, ref: string) =>
        sql<{ id: string; ref: string; label: string; schoolCode: string }>`
          SELECT p.id, p.ref, coalesce(p.display_label, p.ref) AS label, s.code AS school_code FROM mvp.participant p
          JOIN mvp.school s ON s.id = p.school_id WHERE p.event_id = ${eventId} AND p.ref = ${ref}`.pipe(
          Effect.flatMap((rows) =>
            rows[0] ? Effect.succeed(rows[0]) : Effect.fail(fail.notFound('Teilnehmende Person')),
          ),
        );

      const lookup = (eventId: string, ref: string) =>
        Effect.gen(function* () {
          const p = yield* findByRef(eventId, ref);
          const tickets = yield* sql<{
            revoked: boolean;
          }>`SELECT revoked_at IS NOT NULL AS revoked FROM mvp.ticket
            WHERE participant_id = ${p.id} ORDER BY created_at DESC`;
          const admissions = yield* sql<{
            kind: 'entry' | 'reentry';
            method: string;
            admittedAt: Date;
          }>`
            SELECT kind, method, admitted_at FROM mvp.admission WHERE participant_id = ${p.id} ORDER BY admitted_at`;
          const grants = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.reentry_grant
            WHERE participant_id = ${p.id} AND consumed_at IS NULL`;
          return {
            participantId: p.id,
            ref: p.ref,
            label: p.label,
            schoolCode: p.schoolCode,
            ticket: tickets.some((t) => !t.revoked)
              ? 'active'
              : tickets.length > 0
                ? 'revoked'
                : 'none',
            admissions: admissions.map((a) => ({
              kind: a.kind,
              method: a.method,
              at: a.admittedAt.toISOString(),
            })),
            openGrant: (grants[0]?.n ?? 0) > 0,
          } satisfies AdmissionLookup;
        }).pipe(mapSqlError());

      const grantReentry = (actor: OrganizerActor, ref: string) =>
        Effect.gen(function* () {
          const p = yield* findByRef(actor.eventId, ref);
          const entered =
            (yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.admission
            WHERE participant_id = ${p.id} AND kind = 'entry'`)[0]?.n ?? 0;
          if (entered === 0)
            return yield* Effect.fail(fail.invalid('Die Person wurde noch nicht eingelassen.'));
          yield* sql`INSERT INTO mvp.reentry_grant (event_id, participant_id, granted_by)
            VALUES (${actor.eventId}, ${p.id}, ${`user:${actor.userId}`})
            ON CONFLICT (event_id, participant_id) WHERE consumed_at IS NULL DO NOTHING`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'admission.reentry_granted');
        }).pipe(sql.withTransaction, mapSqlError());

      const revokeTicket = (actor: OrganizerActor, ref: string) =>
        Effect.gen(function* () {
          const p = yield* findByRef(actor.eventId, ref);
          yield* sql`UPDATE mvp.ticket SET revoked_at = now() WHERE participant_id = ${p.id} AND revoked_at IS NULL`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'ticket.revoked');
        }).pipe(sql.withTransaction, mapSqlError());

      const admitManually = (actor: OrganizerActor, ref: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          if (event.phase !== 'admission') {
            return { status: 'not_open', participant: null, admittedAt: null } satisfies ScanResult;
          }
          const p = yield* findByRef(actor.eventId, ref);
          const result = yield* admit(actor.eventId, p.id, null, 'manual', `user:${actor.userId}`);
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, `admission.${result.status}`, {
            method: 'manual',
          });
          return result;
        }).pipe(sql.withTransaction, mapSqlError());

      return AdmissionService.of({
        schedule,
        pass,
        infoSearch,
        infoDetail,
        scan,
        overview,
        lookup,
        grantReentry,
        revokeTicket,
        admitManually,
      });
    }),
  );
}
