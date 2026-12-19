/**
 * AccessService: event-scoped invitations and server-side sessions for
 * participants and scanners. Codes and session tokens are high-entropy and
 * stored only as SHA-256 digests. Organizer accounts use Better Auth instead.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { codeHint, INVITATION_LENGTH, normalizeCode, randomCode } from '../../domain/codes';
import { type DomainError, fail } from '../../domain/errors';
import { randomToken, secretDigest } from '../crypto.server';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { OrganizerActor } from './structure.server';

export type AccessKind = 'participant' | 'scanner';

export interface ParticipantActor {
  readonly kind: 'participant';
  readonly sessionId: string;
  readonly eventId: string;
  readonly participantId: string;
}

export interface ScannerActor {
  readonly kind: 'scanner';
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

export interface ScannerInviteDto {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly activeSessions: number;
}

export const SESSION_TTL_HOURS: Record<AccessKind, number> = { participant: 24 * 21, scanner: 16 };

const invalidCode = () =>
  fail.invalid(
    'Dieser Code ist ungültig, abgelaufen oder wurde widerrufen. Bitte prüfe die Eingabe.',
  );

export class AccessService extends Context.Service<
  AccessService,
  {
    redeem(
      kind: AccessKind,
      rawCode: string,
    ): Effect.Effect<{ token: string; eventId: string }, DomainError>;
    resolveParticipant(token: string): Effect.Effect<ParticipantActor | null>;
    resolveScanner(token: string): Effect.Effect<ScannerActor | null>;
    endSession(token: string): Effect.Effect<void>;
    issueParticipantInvites(
      actor: OrganizerActor,
      participantIds: ReadonlyArray<string> | null,
    ): Effect.Effect<ReadonlyArray<IssuedCode>, DomainError>;
    issueScannerInvite(
      actor: OrganizerActor,
      label: string,
    ): Effect.Effect<IssuedCode, DomainError>;
    revokeInvitation(actor: OrganizerActor, invitationId: string): Effect.Effect<void, DomainError>;
    listScannerInvites(eventId: string): Effect.Effect<ReadonlyArray<ScannerInviteDto>>;
  }
>()('forumkit/mvp/AccessService') {
  static readonly layer = Layer.effect(
    AccessService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const invitationExpiry = (endsOn: string) => `${endsOn}T23:59:59Z`;

      const redeem = (kind: AccessKind, rawCode: string) =>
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
          // Same generic error for unknown, wrong-kind, revoked, expired or exhausted codes.
          if (!invitation || invitation.kind !== kind || !invitation.usable) {
            return yield* Effect.fail(invalidCode());
          }
          yield* sql`UPDATE mvp.invitation SET redemption_count = redemption_count + 1, last_redeemed_at = now()
            WHERE id = ${invitation.id}`;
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
          return { token, eventId: invitation.eventId };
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

      const resolveScanner = (token: string) =>
        resolveSession('scanner', token).pipe(
          Effect.map((row) =>
            row
              ? ({
                  kind: 'scanner',
                  sessionId: row.id,
                  eventId: row.eventId,
                  label: row.label,
                } as const)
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
        participantIds: ReadonlyArray<string> | null,
      ) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          const targets =
            participantIds === null
              ? yield* sql<{ id: string; ref: string; displayLabel: string }>`
                  SELECT p.id, p.ref, p.display_label FROM mvp.participant p
                  WHERE p.event_id = ${actor.eventId} AND NOT EXISTS (
                    SELECT 1 FROM mvp.invitation i WHERE i.participant_id = p.id
                      AND i.revoked_at IS NULL AND i.expires_at > now())
                  ORDER BY p.ref`
              : yield* sql<{ id: string; ref: string; displayLabel: string }>`
                  SELECT id, ref, display_label FROM mvp.participant
                  WHERE event_id = ${actor.eventId} AND id IN ${sql.in(participantIds.length > 0 ? participantIds : ['00000000-0000-0000-0000-000000000000'])}
                  ORDER BY ref`;
          if (participantIds !== null && targets.length !== participantIds.length) {
            return yield* Effect.fail(fail.notFound('Teilnehmende'));
          }
          if (participantIds !== null && targets.length > 0) {
            // Re-issuing replaces the previous code and ends its sessions.
            yield* sql`UPDATE mvp.invitation SET revoked_at = now()
              WHERE event_id = ${actor.eventId} AND revoked_at IS NULL
                AND participant_id IN ${sql.in(targets.map((t) => t.id))}`;
          }
          const issued: IssuedCode[] = targets.map((target) => ({
            participantId: target.id,
            ref: target.ref,
            label: target.displayLabel,
            code: randomCode(),
          }));
          for (let i = 0; i < issued.length; i += 1000) {
            const chunk = issued.slice(i, i + 1000).map((entry) => ({
              participant_id: entry.participantId,
              code_hash: secretDigest('invitation', entry.code),
              code_hint: codeHint(entry.code),
            }));
            yield* sql`INSERT INTO mvp.invitation (event_id, kind, participant_id, code_hash, code_hint, expires_at)
              SELECT ${actor.eventId}::uuid, 'participant', x.participant_id::uuid, decode(x.code_hash, 'hex'),
                x.code_hint, ${invitationExpiry(event.endsOn)}::timestamptz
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

      const issueScannerInvite = (actor: OrganizerActor, label: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          const code = randomCode();
          yield* sql`INSERT INTO mvp.invitation (event_id, kind, label, code_hash, code_hint, expires_at, max_redemptions)
            VALUES (${actor.eventId}, 'scanner', ${label}, decode(${secretDigest('invitation', code)}, 'hex'),
              ${codeHint(code)}, ${invitationExpiry(event.endsOn)}::timestamptz, 5)`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'scanner.invitation.issued');
          return { participantId: null, ref: null, label, code } satisfies IssuedCode;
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

      const listScannerInvites = (eventId: string) =>
        sql<{
          id: string;
          label: string;
          codeHint: string;
          createdAt: Date;
          expiresAt: Date;
          revokedAt: Date | null;
          activeSessions: number;
        }>`SELECT i.id, i.label, i.code_hint, i.created_at, i.expires_at, i.revoked_at,
            (SELECT count(*)::int FROM mvp.access_session s WHERE s.invitation_id = i.id
              AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions
          FROM mvp.invitation i WHERE i.event_id = ${eventId} AND i.kind = 'scanner' ORDER BY i.created_at DESC`.pipe(
          Effect.map((rows) =>
            rows.map((r) => ({
              id: r.id,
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
        resolveScanner,
        endSession,
        issueParticipantInvites,
        issueScannerInvite,
        revokeInvitation,
        listScannerInvites,
      });
    }),
  );
}
