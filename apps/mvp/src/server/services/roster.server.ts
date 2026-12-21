/**
 * RosterService: synthetic participant roster with CSV preview/commit and
 * deterministic synthetic generation. Participants carry an opaque reference;
 * a name is stored only when the event collects names (off by default). No
 * contact data or political attributes.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { parseCsv, type RosterRow, type RowError, validateRoster } from '../../domain/csv';
import { type DomainError, fail } from '../../domain/errors';
import { participantLabel, participantRef } from '../../domain/fixtures';
import { rosterEditable } from '../../domain/phases';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { OrganizerActor } from './structure.server';

export const PAGE_SIZE = 50;

export interface ParticipantRowDto {
  readonly id: string;
  readonly ref: string;
  /** Only when the event collects names. */
  readonly name: string | null;
  readonly schoolCode: string;
  readonly submitted: boolean;
  readonly invitation: {
    readonly id: string;
    readonly hint: string;
    readonly redeemed: boolean;
    readonly expiresAt: string;
  } | null;
}

export interface ParticipantPage {
  readonly total: number;
  readonly offset: number;
  readonly rows: ReadonlyArray<ParticipantRowDto>;
}

export interface ImportPreview {
  readonly validRows: number;
  readonly errors: ReadonlyArray<RowError>;
  readonly sample: ReadonlyArray<RosterRow>;
  readonly bySchool: ReadonlyArray<{ readonly schoolCode: string; readonly count: number }>;
}

export class RosterService extends Context.Service<
  RosterService,
  {
    list(eventId: string, search: string, offset: number): Effect.Effect<ParticipantPage>;
    preview(eventId: string, csv: string): Effect.Effect<ImportPreview, DomainError>;
    commit(actor: OrganizerActor, csv: string): Effect.Effect<{ inserted: number }, DomainError>;
    /** Same count for every school, or per school code (others get none). */
    generate(
      actor: OrganizerActor,
      perSchool: number | ReadonlyMap<string, number>,
    ): Effect.Effect<{ inserted: number }, DomainError>;
  }
>()('forumkit/mvp/RosterService') {
  static readonly layer = Layer.effect(
    RosterService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const list = (eventId: string, search: string, offset: number) =>
        Effect.gen(function* () {
          const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
          const totals = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.participant p
            WHERE p.event_id = ${eventId} AND (p.ref ILIKE ${pattern} OR p.display_label ILIKE ${pattern})`;
          const rows = yield* sql<{
            id: string;
            ref: string;
            displayLabel: string | null;
            schoolCode: string;
            submitted: boolean;
            invitationId: string | null;
            codeHint: string | null;
            redemptionCount: number | null;
            expiresAt: Date | null;
          }>`SELECT p.id, p.ref, p.display_label, s.code AS school_code,
              EXISTS (SELECT 1 FROM mvp.preference_submission ps WHERE ps.participant_id = p.id AND ps.revision > 0) AS submitted,
              i.id AS invitation_id, i.code_hint, i.redemption_count, i.expires_at
            FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            LEFT JOIN LATERAL (SELECT id, code_hint, redemption_count, expires_at FROM mvp.invitation
              WHERE participant_id = p.id AND revoked_at IS NULL AND expires_at > now()
              ORDER BY created_at DESC LIMIT 1) i ON true
            WHERE p.event_id = ${eventId} AND (p.ref ILIKE ${pattern} OR p.display_label ILIKE ${pattern})
            ORDER BY s.code, p.ref LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
          return {
            total: totals[0]?.n ?? 0,
            offset,
            rows: rows.map((r) => ({
              id: r.id,
              ref: r.ref,
              name: r.displayLabel,
              schoolCode: r.schoolCode,
              submitted: r.submitted,
              invitation: r.invitationId
                ? {
                    id: r.invitationId,
                    hint: r.codeHint ?? '',
                    redeemed: (r.redemptionCount ?? 0) > 0,
                    expiresAt: r.expiresAt?.toISOString() ?? '',
                  }
                : null,
            })),
          } satisfies ParticipantPage;
        }).pipe(Effect.orDie);

      const validate = (eventId: string, csv: string) =>
        Effect.gen(function* () {
          const parsed = parseCsv(csv);
          if (!parsed.ok) return yield* Effect.fail(fail.invalid(parsed.message));
          const schools = yield* sql<{
            code: string;
            id: string;
          }>`SELECT code, id FROM mvp.school WHERE event_id = ${eventId}`;
          const refs = yield* sql<{
            ref: string;
          }>`SELECT ref FROM mvp.participant WHERE event_id = ${eventId}`;
          const event = yield* loadEvent(sql, eventId);
          const result = validateRoster(
            parsed.rows,
            new Set(schools.map((s) => s.code)),
            new Set(refs.map((r) => r.ref)),
            { collectNames: event.collectNames },
          );
          return { result, schools, existingRefs: new Set(refs.map((r) => r.ref)) };
        });

      const preview = (eventId: string, csv: string) =>
        Effect.gen(function* () {
          const { result } = yield* validate(eventId, csv);
          const bySchool = new Map<string, number>();
          for (const row of result.rows)
            bySchool.set(row.schoolCode, (bySchool.get(row.schoolCode) ?? 0) + 1);
          return {
            validRows: result.rows.length,
            errors: result.errors.slice(0, 200),
            sample: result.rows.slice(0, 10),
            bySchool: [...bySchool.entries()].map(([schoolCode, count]) => ({ schoolCode, count })),
          } satisfies ImportPreview;
        }).pipe(mapSqlError());

      /** Next free numeric suffix per school for generated references. */
      const nextNumbers = (eventId: string) =>
        sql<{ code: string; id: string; n: number }>`SELECT s.code, s.id,
            (SELECT count(*)::int FROM mvp.participant p WHERE p.school_id = s.id) AS n
          FROM mvp.school s WHERE s.event_id = ${eventId} ORDER BY s.code`;

      const insertRows = (
        eventId: string,
        rows: ReadonlyArray<{ schoolId: string; ref: string; label: string | null }>,
      ) =>
        Effect.gen(function* () {
          for (let i = 0; i < rows.length; i += 1000) {
            const chunk = rows
              .slice(i, i + 1000)
              .map((r) => ({ school_id: r.schoolId, ref: r.ref, label: r.label }));
            yield* sql`INSERT INTO mvp.participant (event_id, school_id, ref, display_label)
              SELECT ${eventId}::uuid, x.school_id::uuid, x.ref, x.label
              FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS x(school_id text, ref text, label text)`;
          }
        });

      const lockRosterEditable = (eventId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId, true);
          if (!rosterEditable(event.phase)) {
            return yield* Effect.fail(
              fail.phase(
                'Nach der Veröffentlichung können keine Teilnehmenden mehr hinzugefügt werden.',
              ),
            );
          }
          return event;
        });

      const commit = (actor: OrganizerActor, csv: string) =>
        Effect.gen(function* () {
          yield* lockRosterEditable(actor.eventId);
          // Re-validate inside the transaction against current data: no stale previews.
          const { result, schools, existingRefs } = yield* validate(actor.eventId, csv);
          if (result.errors.length > 0) {
            return yield* Effect.fail(
              fail.invalid(
                `Import abgebrochen: ${result.errors.length} fehlerhafte Zeile(n). Es wurde nichts gespeichert.`,
                result.errors.slice(0, 200),
              ),
            );
          }
          const schoolId = new Map(schools.map((s) => [s.code, s.id]));
          const counters = new Map((yield* nextNumbers(actor.eventId)).map((s) => [s.code, s.n]));
          const used = new Set([
            ...existingRefs,
            ...result.rows.flatMap((r) => (r.ref ? [r.ref] : [])),
          ]);
          const rows = result.rows.map((row) => {
            let ref = row.ref;
            while (!ref || (row.ref === null && used.has(ref))) {
              const n = (counters.get(row.schoolCode) ?? 0) + 1;
              counters.set(row.schoolCode, n);
              ref = participantRef(row.schoolCode, n);
            }
            used.add(ref);
            return { schoolId: schoolId.get(row.schoolCode) ?? '', ref, label: row.label };
          });
          yield* insertRows(actor.eventId, rows);
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'roster.imported', {
            count: rows.length,
          });
          return { inserted: rows.length };
        }).pipe(
          sql.withTransaction,
          mapSqlError('Import abgebrochen: doppelte Referenz. Es wurde nichts gespeichert.'),
        );

      const generate = (actor: OrganizerActor, perSchool: number | ReadonlyMap<string, number>) =>
        Effect.gen(function* () {
          const event = yield* lockRosterEditable(actor.eventId);
          const schools = yield* nextNumbers(actor.eventId);
          if (schools.length === 0)
            return yield* Effect.fail(fail.invalid('Lege zuerst mindestens eine Schule an.'));
          const existing = new Set(
            (yield* sql<{
              ref: string;
            }>`SELECT ref FROM mvp.participant WHERE event_id = ${actor.eventId}`).map(
              (r) => r.ref,
            ),
          );
          const rows: Array<{ schoolId: string; ref: string; label: string | null }> = [];
          for (const school of schools) {
            let n = school.n;
            const count =
              typeof perSchool === 'number' ? perSchool : (perSchool.get(school.code) ?? 0);
            for (let i = 0; i < count; i++) {
              let ref: string;
              do {
                n++;
                ref = participantRef(school.code, n);
              } while (existing.has(ref));
              existing.add(ref);
              rows.push({
                schoolId: school.id,
                ref,
                label: event.collectNames ? participantLabel(school.code, n) : null,
              });
            }
          }
          yield* insertRows(actor.eventId, rows);
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'roster.generated', {
            count: rows.length,
          });
          return { inserted: rows.length };
        }).pipe(sql.withTransaction, mapSqlError());

      return RosterService.of({ list, preview, commit, generate });
    }),
  );
}
