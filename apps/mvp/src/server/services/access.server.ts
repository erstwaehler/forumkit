/**
 * AccessService: event-scoped invitation links and server-side sessions for
 * participants, scanners and Info Point staff. Invitation tokens and session
 * tokens are high-entropy and stored only as SHA-256 digests; a link is
 * exchanged for an HttpOnly session cookie. Organizer accounts use Better Auth.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { codeHint, INVITATION_LENGTH, normalizeCode, randomCode } from '../../domain/codes';
import { type DomainError, fail } from '../../domain/errors';
import { randomToken, secretDigest } from '../crypto.server';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { OrganizerActor } from './structure.server';

export type AccessKind = 'participant' | 'scanner' | 'infopoint';
export type StaffKind = 'scanner' | 'infopoint';

export interface ParticipantActor {
  readonly kind: 'participant';
  readonly sessionId: string;
  readonly eventId: string;
  readonly participantId: string;
}

export interface StaffActor {
  readonly kind: StaffKind;
  readonly sessionId: string;
  readonly eventId: string;
  readonly label: string;
}

export interface IssuedCode {
  readonly participantId: string | null;
  readonly ref: string | null;
  readonly label: string;
  readonly code: string;
}

export interface StaffInviteDto {
  readonly id: string;
  readonly kind: StaffKind;
  readonly label: string;
  readonly hint: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly activeSessions: number;
}

export const SESSION_TTL_HOURS: Record<AccessKind, number> = {
  participant: 24 * 21,
  scanner: 16,
  infopoint: 16,
};

/**
 * How often one link may be exchanged for a session (e.g. phone and laptop).
 * Pending maintainer decision; see README "Offene Entscheidungen".
 */
export const MAX_REDEMPTIONS: Record<AccessKind, number> = {
  participant: 3,
  scanner: 5,
  infopoint: 5,
};

const invalidCode = () =>
  fail.invalid(
    'Dieser Code ist ungültig, abgelaufen oder wurde widerrufen. Bitte prüfe die Eingabe.',
  );

export class AccessService extends Context.Service<
  AccessService,
  {
    /** Exchanges a link token (any kind) for a session of the invitation's kind. */
    redeem(
      rawCode: string,
      expect?: AccessKind,
    ): Effect.Effect<{ token: string; eventId: string; kind: AccessKind }, DomainError>;
    resolveParticipant(token: string): Effect.Effect<ParticipantActor | null>;
    resolveStaff(kind: StaffKind, token: string): Effect.Effect<StaffActor | null>;
    endSession(token: string): Effect.Effect<void>;
    /** missing: people without an active link; all: replaces every link; ids: those people. */
    issueParticipantInvites(
      actor: OrganizerActor,
      participantIds: ReadonlyArray<string> | 'missing' | 'all',
    ): Effect.Effect<ReadonlyArray<IssuedCode>, DomainError>;
    issueStaffInvite(
      actor: OrganizerActor,
      kind: StaffKind,
      label: string,
    ): Effect.Effect<IssuedCode, DomainError>;
    revokeInvitation(actor: OrganizerActor, invitationId: string): Effect.Effect<void, DomainError>;
    revokeParticipantInvites(
      actor: OrganizerActor,
      participantId: string,
    ): Effect.Effect<void, DomainError>;
    listStaffInvites(eventId: string): Effect.Effect<ReadonlyArray<StaffInviteDto>>;
  }
>()('forumkit/mvp/AccessService') {
  static readonly layer = Layer.effect(
    AccessService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const invitationExpiry = (endsOn: string) => `${endsOn}T23:59:59Z`;

      const redeem = (rawCode: string, expect?: AccessKind) =>
        Effect.gen(function* () {
          const code = normalizeCode(rawCode, INVITATION_LENGTH);
          if (!code) return yield* Effect.fail(invalidCode());
          const digest = secretDigest('invitation', code);
          const rows = yield* sql<{
            id: string;
            eventId: string;
            participantId: string | null;
            kind: AccessKind;
            usable: boolean;
          }>`SELECT id, event_id, participant_id, kind,
              (revoked_at IS NULL AND expires_at > now() AND redemption_count < max_redemptions) AS usable
            FROM mvp.invitation WHERE code_hash = decode(${digest}, 'hex') FOR UPDATE`;
          const invitation = rows[0];
          // Same generic error for unknown, revoked, expired or exhausted links.
          if (!invitation?.usable || (expect && invitation.kind !== expect)) {
            return yield* Effect.fail(invalidCode());
          }
          yield* sql`UPDATE mvp.invitation SET redemption_count = redemption_count + 1, last_redeemed_at = now()
            WHERE id = ${invitation.id}`;
          const kind = invitation.kind;
          const token = randomToken();
          yield* sql`INSERT INTO mvp.access_session (token_hash, event_id, kind, participant_id, invitation_id, expires_at)
            VALUES (decode(${secretDigest('session', token)}, 'hex'), ${invitation.eventId}, ${kind},
              ${invitation.participantId}, ${invitation.id}, now() + make_interval(hours => ${SESSION_TTL_HOURS[kind]}))`;
          yield* audit(
            sql,
            invitation.eventId,
            `${kind}-invitation:${invitation.id}`,
            `${kind}.session.created`,
          );
          return { token, eventId: invitation.eventId, kind };
        }).pipe(sql.withTransaction, mapSqlError());

      const resolveSession = (kind: AccessKind, token: string) =>
        sql<{ id: string; eventId: string; participantId: string | null; label: string }>`
          SELECT s.id, s.event_id, s.participant_id, i.label FROM mvp.access_session s
          JOIN mvp.invitation i ON i.id = s.invitation_id
          WHERE s.token_hash = decode(${secretDigest('session', token)}, 'hex') AND s.kind = ${kind}
            AND s.revoked_at IS NULL AND s.expires_at > now() AND i.revoked_at IS NULL`.pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orDie,
        );

      const resolveParticipant = (token: string) =>
        resolveSession('participant', token).pipe(
          Effect.map((row) =>
            row?.participantId
              ? ({
                  kind: 'participant',
                  sessionId: row.id,
                  eventId: row.eventId,
                  participantId: row.participantId,
                } as const)
              : null,
          ),
        );

      const resolveStaff = (kind: StaffKind, token: string) =>
        resolveSession(kind, token).pipe(
          Effect.map((row) =>
            row
              ? ({ kind, sessionId: row.id, eventId: row.eventId, label: row.label } as const)
              : null,
          ),
        );

      const endSession = (token: string) =>
        sql`UPDATE mvp.access_session SET revoked_at = now()
          WHERE token_hash = decode(${secretDigest('session', token)}, 'hex') AND revoked_at IS NULL`.pipe(
          Effect.asVoid,
          Effect.orDie,
        );

      const issueParticipantInvites = (
        actor: OrganizerActor,
        selection: ReadonlyArray<string> | 'missing' | 'all',
      ) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          type Target = { id: string; ref: string; displayLabel: string | null };
          const targets =
            selection === 'missing'
              ? yield* sql<Target>`
                  SELECT p.id, p.ref, p.display_label FROM mvp.participant p
                  WHERE p.event_id = ${actor.eventId} AND NOT EXISTS (
                    SELECT 1 FROM mvp.invitation i WHERE i.participant_id = p.id
                      AND i.revoked_at IS NULL AND i.expires_at > now()
                      AND i.redemption_count < i.max_redemptions)
                  ORDER BY p.ref`
              : selection === 'all'
                ? yield* sql<Target>`SELECT id, ref, display_label FROM mvp.participant
                    WHERE event_id = ${actor.eventId} ORDER BY ref`
                : yield* sql<Target>`
                  SELECT id, ref, display_label FROM mvp.participant
                  WHERE event_id = ${actor.eventId} AND id IN ${sql.in(selection.length > 0 ? selection : ['00000000-0000-0000-0000-000000000000'])}
                  ORDER BY ref`;
          if (typeof selection !== 'string' && targets.length !== selection.length) {
            return yield* Effect.fail(fail.notFound('Teilnehmende'));
          }
          if (targets.length > 0) {
            // A new link replaces the previous one and ends its sessions.
            const ids = targets.map((t) => t.id);
            for (let i = 0; i < ids.length; i += 1000) {
              const chunk = ids.slice(i, i + 1000);
              yield* sql`UPDATE mvp.access_session SET revoked_at = now()
                WHERE event_id = ${actor.eventId} AND revoked_at IS NULL AND participant_id IN ${sql.in(chunk)}`;
              yield* sql`UPDATE mvp.invitation SET revoked_at = now()
                WHERE event_id = ${actor.eventId} AND revoked_at IS NULL AND participant_id IN ${sql.in(chunk)}`;
            }
          }
          const issued: IssuedCode[] = targets.map((target) => ({
            participantId: target.id,
            ref: target.ref,
            label: target.displayLabel ?? '',
            code: randomCode(),
          }));
          for (let i = 0; i < issued.length; i += 1000) {
            const chunk = issued.slice(i, i + 1000).map((entry) => ({
              participant_id: entry.participantId,
              code_hash: secretDigest('invitation', entry.code),
              code_hint: codeHint(entry.code),
            }));
            yield* sql`INSERT INTO mvp.invitation (event_id, kind, participant_id, code_hash, code_hint, expires_at, max_redemptions)
              SELECT ${actor.eventId}::uuid, 'participant', x.participant_id::uuid, decode(x.code_hash, 'hex'),
                x.code_hint, ${invitationExpiry(event.endsOn)}::timestamptz, ${MAX_REDEMPTIONS.participant}
              FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb)
                AS x(participant_id text, code_hash text, code_hint text)`;
          }
          yield* audit(
            sql,
            actor.eventId,
            `user:${actor.userId}`,
            'participant.invitations.issued',
            {
              count: issued.length,
            },
          );
          return issued;
        }).pipe(sql.withTransaction, mapSqlError());

      const issueStaffInvite = (actor: OrganizerActor, kind: StaffKind, label: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          const code = randomCode();
          yield* sql`INSERT INTO mvp.invitation (event_id, kind, label, code_hash, code_hint, expires_at, max_redemptions)
            VALUES (${actor.eventId}, ${kind}, ${label}, decode(${secretDigest('invitation', code)}, 'hex'),
              ${codeHint(code)}, ${invitationExpiry(event.endsOn)}::timestamptz, ${MAX_REDEMPTIONS[kind]})`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, `${kind}.invitation.issued`);
          return { participantId: null, ref: null, label, code } satisfies IssuedCode;
        }).pipe(sql.withTransaction, mapSqlError());

      const revokeParticipantInvites = (actor: OrganizerActor, participantId: string) =>
        Effect.gen(function* () {
          const own = yield* sql<{ id: string }>`SELECT id FROM mvp.participant
            WHERE id = ${participantId} AND event_id = ${actor.eventId}`;
          if (!own[0]) return yield* Effect.fail(fail.notFound('Teilnehmende'));
          yield* sql`UPDATE mvp.invitation SET revoked_at = now()
            WHERE participant_id = ${participantId} AND event_id = ${actor.eventId} AND revoked_at IS NULL`;
          yield* sql`UPDATE mvp.access_session SET revoked_at = now()
            WHERE participant_id = ${participantId} AND event_id = ${actor.eventId} AND revoked_at IS NULL`;
          yield* audit(
            sql,
            actor.eventId,
            `user:${actor.userId}`,
            'participant.invitation.revoked',
          );
        }).pipe(sql.withTransaction, mapSqlError());

      const revokeInvitation = (actor: OrganizerActor, invitationId: string) =>
        Effect.gen(function* () {
          const rows = yield* sql<{
            id: string;
          }>`UPDATE mvp.invitation SET revoked_at = coalesce(revoked_at, now())
            WHERE id = ${invitationId} AND event_id = ${actor.eventId} RETURNING id`;
          if (rows.length === 0) return yield* Effect.fail(fail.notFound('Einladung'));
          yield* sql`UPDATE mvp.access_session SET revoked_at = now()
            WHERE invitation_id = ${invitationId} AND revoked_at IS NULL`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'invitation.revoked');
        }).pipe(sql.withTransaction, mapSqlError());

      const listStaffInvites = (eventId: string) =>
        sql<{
          id: string;
          kind: StaffKind;
          label: string;
          codeHint: string;
          createdAt: Date;
          expiresAt: Date;
          revokedAt: Date | null;
          activeSessions: number;
        }>`SELECT i.id, i.kind, i.label, i.code_hint, i.created_at, i.expires_at, i.revoked_at,
            (SELECT count(*)::int FROM mvp.access_session s WHERE s.invitation_id = i.id
              AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions
          FROM mvp.invitation i WHERE i.event_id = ${eventId} AND i.kind IN ('scanner', 'infopoint')
          ORDER BY i.created_at DESC`.pipe(
          Effect.map((rows) =>
            rows.map((r) => ({
              id: r.id,
              kind: r.kind,
              label: r.label,
              hint: r.codeHint,
              createdAt: r.createdAt.toISOString(),
              expiresAt: r.expiresAt.toISOString(),
              revoked: r.revokedAt !== null,
              activeSessions: r.activeSessions,
            })),
          ),
          Effect.orDie,
        );

      return AccessService.of({
        redeem,
        resolveParticipant,
        resolveStaff,
        endSession,
        issueParticipantInvites,
        issueStaffInvite,
        revokeInvitation,
        revokeParticipantInvites,
        listStaffInvites,
      });
    }),
  );
}
