/**
 * AllocationService: generates, reviews, edits, publishes and exports
 * versioned allocation runs. The algorithm itself is the pure
 * `domain/allocation.ts`; this service owns persistence and transactions.
 *
 * Future adapter boundary: `loadInput` produces pseudonymous solver input
 * (opaque ids only). A gRPC Solver client could replace `allocate()` here
 * without changing the UI or the persistence model.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {
  ALGORITHM_ID,
  type AllocationInput,
  type Assignment,
  allocate,
  buildOverlap,
  type Diagnostic,
  validateAllocation,
} from '../../domain/allocation';
import { toCsv } from '../../domain/csv';
import { type DomainError, fail } from '../../domain/errors';
import { type AllocationMetrics, computeMetrics } from '../../domain/metrics';
import { formatTime } from '../../domain/time';
import { sha256Hex } from '../crypto.server';
import { audit, loadEvent, mapSqlError } from '../sql.server';
import type { OrganizerActor } from './structure.server';

export interface RunSummary {
  readonly id: string;
  readonly version: number;
  readonly status: 'draft' | 'published' | 'superseded';
  readonly seed: string;
  readonly algorithm: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly publishedAt: string | null;
  readonly durationMs: number;
  readonly assignments: number;
  readonly stale: boolean;
}

export interface RunDetail {
  readonly run: RunSummary;
  readonly assignmentCount: number;
  readonly metrics: AllocationMetrics;
  readonly diagnostics: ReadonlyArray<Diagnostic>;
  readonly violations: number;
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly topic: string;
    readonly room: string;
    readonly slotId: string;
    readonly assigned: number;
    readonly capacity: number;
  }>;
  readonly slots: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly startsAt: string;
    readonly endsAt: string;
  }>;
  readonly topics: ReadonlyArray<{
    readonly id: string;
    readonly code: string;
    readonly title: string;
  }>;
  readonly incomplete: ReadonlyArray<{
    readonly participantId: string;
    readonly ref: string;
    readonly label: string;
    readonly schoolCode: string;
    readonly assigned: number;
  }>;
  readonly incompleteTotal: number;
}

export interface ParticipantPlan {
  readonly participant: {
    readonly id: string;
    readonly ref: string;
    readonly label: string;
    readonly schoolCode: string;
  };
  readonly slots: ReadonlyArray<{
    readonly slotId: string;
    readonly label: string;
    readonly market: boolean;
    readonly current: { readonly sessionId: string; readonly rank: number | null } | null;
    readonly options: ReadonlyArray<{
      readonly sessionId: string;
      readonly topic: string;
      readonly room: string;
      readonly remaining: number;
      readonly rank: number | null;
      readonly blockedReason: string | null;
    }>;
  }>;
}

interface LoadedInput {
  readonly input: AllocationInput;
  readonly fingerprint: string;
}

export class AllocationService extends Context.Service<
  AllocationService,
  {
    loadInput(eventId: string, seed: string): Effect.Effect<LoadedInput, DomainError>;
    generate(
      actor: OrganizerActor,
      seed: string,
    ): Effect.Effect<{ runId: string; version: number }, DomainError>;
    runs(eventId: string): Effect.Effect<ReadonlyArray<RunSummary>, DomainError>;
    detail(eventId: string, runId: string): Effect.Effect<RunDetail, DomainError>;
    participantPlan(
      eventId: string,
      runId: string,
      ref: string,
    ): Effect.Effect<ParticipantPlan, DomainError>;
    move(
      actor: OrganizerActor,
      input: {
        runId: string;
        revision: number;
        participantId: string;
        slotId: string;
        sessionId: string | null;
      },
    ): Effect.Effect<{ revision: number }, DomainError>;
    publish(
      actor: OrganizerActor,
      runId: string,
      revision: number,
    ): Effect.Effect<void, DomainError>;
    copy(
      actor: OrganizerActor,
      runId: string,
    ): Effect.Effect<{ runId: string; version: number }, DomainError>;
    remove(actor: OrganizerActor, runId: string): Effect.Effect<void, DomainError>;
    exportCsv(
      eventId: string,
      runId: string,
      kind: 'sessions' | 'summary',
    ): Effect.Effect<{ filename: string; content: string }, DomainError>;
  }
>()('forumkit/mvp/AllocationService') {
  static readonly layer = Layer.effect(
    AllocationService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const loadInput = (eventId: string, seed: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const slots = yield* sql<{ id: string; startsAt: Date; endsAt: Date }>`
            SELECT id, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY id`;
          const sessions = yield* sql<{
            id: string;
            topicId: string;
            slotId: string;
            capacity: number;
          }>`
            SELECT id, topic_id, slot_id, capacity FROM mvp.session WHERE event_id = ${eventId} ORDER BY id`;
          const participants = yield* sql<{ id: string; marketSlotId: string | null }>`
            SELECT p.id, s.market_slot_id FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            WHERE p.event_id = ${eventId} ORDER BY p.id`;
          const choices = yield* sql<{ participantId: string; topicId: string }>`
            SELECT participant_id, topic_id FROM mvp.preference_choice WHERE event_id = ${eventId}
            ORDER BY participant_id, rank`;
          const prefs = new Map<string, string[]>();
          for (const c of choices) {
            const list = prefs.get(c.participantId) ?? [];
            list.push(c.topicId);
            prefs.set(c.participantId, list);
          }
          const input: AllocationInput = {
            slots: slots.map((s) => ({
              id: s.id,
              startsAt: s.startsAt.getTime(),
              endsAt: s.endsAt.getTime(),
            })),
            sessions,
            participants: participants.map((p) => ({
              id: p.id,
              preferences: prefs.get(p.id) ?? [],
              blockedSlotIds: p.marketSlotId ? [p.marketSlotId] : [],
            })),
            assignmentCount: event.assignmentCount,
            seed,
          };
          const fingerprint = sha256Hex(
            JSON.stringify({ ...input, seed: undefined, algorithm: ALGORITHM_ID }),
          );
          return { input, fingerprint };
        }).pipe(mapSqlError());

      const loadAssignments = (runId: string) =>
        sql<Assignment>`SELECT participant_id, session_id, slot_id, topic_id, preference_rank, source
          FROM mvp.assignment WHERE run_id = ${runId}`;

      const insertAssignments = (
        eventId: string,
        runId: string,
        assignments: ReadonlyArray<Assignment>,
      ) =>
        Effect.gen(function* () {
          for (let i = 0; i < assignments.length; i += 2000) {
            const chunk = assignments.slice(i, i + 2000).map((a) => ({
              p: a.participantId,
              x: a.sessionId,
              s: a.slotId,
              t: a.topicId,
              r: a.preferenceRank,
              o: a.source,
            }));
            yield* sql`INSERT INTO mvp.assignment
                (run_id, event_id, participant_id, session_id, slot_id, topic_id, preference_rank, source)
              SELECT ${runId}::uuid, ${eventId}::uuid, x.p::uuid, x.x::uuid, x.s::uuid, x.t::uuid, x.r, x.o
              FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS x(p text, x text, s text, t text, r int, o text)`;
          }
        });

      const lockRun = (eventId: string, runId: string) =>
        Effect.gen(function* () {
          const run = (yield* sql<{
            id: string;
            status: string;
            revision: number;
            version: number;
            inputFingerprint: string;
          }>`
            SELECT id, status, revision, version, input_fingerprint FROM mvp.allocation_run
            WHERE id = ${runId} AND event_id = ${eventId} FOR UPDATE`)[0];
          if (!run) return yield* Effect.fail(fail.notFound('Zuteilungsversion'));
          return run;
        });

      const nextVersion = (eventId: string) =>
        sql<{
          v: number;
        }>`SELECT coalesce(max(version), 0)::int + 1 AS v FROM mvp.allocation_run WHERE event_id = ${eventId}`.pipe(
          Effect.map((rows) => rows[0]?.v ?? 1),
        );

      const generate = (actor: OrganizerActor, seed: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.phase !== 'preferences_closed' && event.phase !== 'allocation_draft') {
            return yield* Effect.fail(
              fail.phase(
                'Eine Zuteilung kann erst nach dem Schließen der Wunschabgabe berechnet werden.',
              ),
            );
          }
          const { input, fingerprint } = yield* loadInput(actor.eventId, seed);
          if (input.participants.length === 0 || input.sessions.length === 0) {
            return yield* Effect.fail(fail.invalid('Es gibt keine Teilnehmenden oder Sitzungen.'));
          }
          const started = performance.now();
          const result = allocate(input);
          const durationMs = Math.round(performance.now() - started);
          const violations = validateAllocation(input, result.assignments);
          if (violations.length > 0) {
            // Defensive: never persist an allocation that breaks a hard constraint.
            return yield* Effect.die(new Error('allocation produced hard-constraint violations'));
          }
          const version = yield* nextVersion(actor.eventId);
          const runId =
            (yield* sql<{ id: string }>`INSERT INTO mvp.allocation_run
              (event_id, version, status, algorithm, seed, input_fingerprint, diagnostics, duration_ms, created_by)
            VALUES (${actor.eventId}, ${version}, 'draft', ${result.algorithm}, ${seed}, ${fingerprint},
              ${JSON.stringify(result.diagnostics)}::jsonb, ${durationMs}, ${`user:${actor.userId}`}) RETURNING id`)[0]
              ?.id ?? '';
          yield* insertAssignments(actor.eventId, runId, result.assignments);
          if (event.phase !== 'allocation_draft') {
            yield* sql`UPDATE mvp.event SET phase = 'allocation_draft', version = version + 1, updated_at = now()
              WHERE id = ${actor.eventId}`;
          }
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'allocation.generated', {
            version,
            assignments: result.assignments.length,
            incomplete: result.unassigned.length,
          });
          return { runId, version };
        }).pipe(sql.withTransaction, mapSqlError());

      const summaries = (eventId: string, currentFingerprint: string) =>
        sql<{
          id: string;
          version: number;
          status: RunSummary['status'];
          seed: string;
          algorithm: string;
          revision: number;
          createdAt: Date;
          publishedAt: Date | null;
          durationMs: number;
          assignments: number;
          inputFingerprint: string;
        }>`SELECT r.id, r.version, r.status, r.seed, r.algorithm, r.revision, r.created_at, r.published_at,
            r.duration_ms, r.input_fingerprint,
            (SELECT count(*)::int FROM mvp.assignment a WHERE a.run_id = r.id) AS assignments
          FROM mvp.allocation_run r WHERE r.event_id = ${eventId} ORDER BY r.version DESC`.pipe(
          Effect.map((rows) =>
            rows.map(
              (r): RunSummary => ({
                id: r.id,
                version: r.version,
                status: r.status,
                seed: r.seed,
                algorithm: r.algorithm,
                revision: r.revision,
                createdAt: r.createdAt.toISOString(),
                publishedAt: r.publishedAt?.toISOString() ?? null,
                durationMs: r.durationMs,
                assignments: r.assignments,
                stale: r.inputFingerprint !== currentFingerprint,
              }),
            ),
          ),
        );

      const runs = (eventId: string) =>
        Effect.gen(function* () {
          const { fingerprint } = yield* loadInput(eventId, 'x');
          return yield* summaries(eventId, fingerprint);
        }).pipe(mapSqlError());

      const detail = (eventId: string, runId: string) =>
        Effect.gen(function* () {
          const { input, fingerprint } = yield* loadInput(eventId, 'x');
          const run = (yield* summaries(eventId, fingerprint)).find((r) => r.id === runId);
          if (!run) return yield* Effect.fail(fail.notFound('Zuteilungsversion'));
          const assignments = yield* loadAssignments(runId);
          const diagnosticsRow = (yield* sql<{ diagnostics: ReadonlyArray<Diagnostic> }>`
            SELECT diagnostics FROM mvp.allocation_run WHERE id = ${runId}`)[0];
          const labels = yield* sql<{
            id: string;
            topic: string;
            room: string;
            slotId: string;
            capacity: number;
          }>`
            SELECT x.id, t.title AS topic, r.name AS room, x.slot_id, x.capacity FROM mvp.session x
            JOIN mvp.topic t ON t.id = x.topic_id JOIN mvp.room r ON r.id = x.room_id
            JOIN mvp.time_slot s ON s.id = x.slot_id
            WHERE x.event_id = ${eventId} ORDER BY s.starts_at, r.code`;
          const slots = yield* sql<{ id: string; label: string; startsAt: Date; endsAt: Date }>`
            SELECT id, label, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY starts_at`;
          const topics = yield* sql<{ id: string; code: string; title: string }>`
            SELECT id, code, title FROM mvp.topic WHERE event_id = ${eventId} ORDER BY code`;
          const load = new Map<string, number>();
          const perParticipant = new Map<string, number>();
          for (const a of assignments) {
            load.set(a.sessionId, (load.get(a.sessionId) ?? 0) + 1);
            perParticipant.set(a.participantId, (perParticipant.get(a.participantId) ?? 0) + 1);
          }
          const incompleteIds = input.participants
            .filter((p) => (perParticipant.get(p.id) ?? 0) < input.assignmentCount)
            .map((p) => p.id);
          const incomplete =
            incompleteIds.length === 0
              ? []
              : yield* sql<{
                  participantId: string;
                  ref: string;
                  label: string;
                  schoolCode: string;
                }>`
                  SELECT p.id AS participant_id, p.ref, p.display_label AS label, s.code AS school_code
                  FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
                  WHERE p.id IN ${sql.in(incompleteIds.slice(0, 200))} ORDER BY s.code, p.ref`;
          return {
            run,
            assignmentCount: input.assignmentCount,
            metrics: computeMetrics(input, assignments),
            diagnostics: diagnosticsRow?.diagnostics ?? [],
            violations: validateAllocation(input, assignments).length,
            sessions: labels.map((l) => ({ ...l, assigned: load.get(l.id) ?? 0 })),
            slots: slots.map((s) => ({
              id: s.id,
              label: s.label,
              startsAt: s.startsAt.toISOString(),
              endsAt: s.endsAt.toISOString(),
            })),
            topics,
            incomplete: incomplete.map((p) => ({
              ...p,
              assigned: perParticipant.get(p.participantId) ?? 0,
            })),
            incompleteTotal: incompleteIds.length,
          } satisfies RunDetail;
        }).pipe(mapSqlError());

      const participantPlan = (eventId: string, runId: string, ref: string) =>
        Effect.gen(function* () {
          const p = (yield* sql<{
            id: string;
            ref: string;
            label: string;
            schoolCode: string;
            marketSlotId: string | null;
          }>`
            SELECT p.id, p.ref, p.display_label AS label, s.code AS school_code, s.market_slot_id
            FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            WHERE p.event_id = ${eventId} AND p.ref = ${ref}`)[0];
          if (!p) return yield* Effect.fail(fail.notFound('Teilnehmende Person'));
          yield* lockRunRead(eventId, runId);
          const slots = yield* sql<{ id: string; label: string; startsAt: Date; endsAt: Date }>`
            SELECT id, label, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY starts_at`;
          const overlap = buildOverlap(
            slots.map((s) => ({
              id: s.id,
              startsAt: s.startsAt.getTime(),
              endsAt: s.endsAt.getTime(),
            })),
          );
          const sessions = yield* sql<{
            id: string;
            slotId: string;
            topicId: string;
            topic: string;
            room: string;
            capacity: number;
            used: number;
          }>`
            SELECT x.id, x.slot_id, x.topic_id, t.title AS topic, r.name AS room, x.capacity,
              (SELECT count(*)::int FROM mvp.assignment a WHERE a.run_id = ${runId} AND a.session_id = x.id) AS used
            FROM mvp.session x JOIN mvp.topic t ON t.id = x.topic_id JOIN mvp.room r ON r.id = x.room_id
            WHERE x.event_id = ${eventId} ORDER BY r.code`;
          const mine = yield* sql<{
            slotId: string;
            sessionId: string;
            topicId: string;
            preferenceRank: number | null;
          }>`
            SELECT slot_id, session_id, topic_id, preference_rank FROM mvp.assignment
            WHERE run_id = ${runId} AND participant_id = ${p.id}`;
          const prefs = (yield* sql<{ topicId: string }>`SELECT topic_id FROM mvp.preference_choice
            WHERE participant_id = ${p.id} ORDER BY rank`).map((c) => c.topicId);
          const blocked = new Set(p.marketSlotId ? [...(overlap.get(p.marketSlotId) ?? [])] : []);
          return {
            participant: { id: p.id, ref: p.ref, label: p.label, schoolCode: p.schoolCode },
            slots: slots.map((slot) => {
              const current = mine.find((m) => m.slotId === slot.id);
              const otherTopics = new Set(
                mine.filter((m) => m.slotId !== slot.id).map((m) => m.topicId),
              );
              const conflict = mine.some(
                (m) => m.slotId !== slot.id && overlap.get(m.slotId)?.has(slot.id),
              );
              return {
                slotId: slot.id,
                label: slot.label,
                market: blocked.has(slot.id),
                current: current
                  ? { sessionId: current.sessionId, rank: current.preferenceRank }
                  : null,
                options: sessions
                  .filter((s) => s.slotId === slot.id)
                  .map((s) => {
                    const remaining = s.capacity - s.used + (current?.sessionId === s.id ? 1 : 0);
                    const blockedReason = blocked.has(slot.id)
                      ? 'Politischer Markt'
                      : conflict
                        ? 'Zeitkonflikt'
                        : otherTopics.has(s.topicId)
                          ? 'Thema bereits zugeteilt'
                          : remaining <= 0
                            ? 'Voll'
                            : null;
                    const index = prefs.indexOf(s.topicId);
                    return {
                      sessionId: s.id,
                      topic: s.topic,
                      room: s.room,
                      remaining,
                      rank: index === -1 ? null : index + 1,
                      blockedReason,
                    };
                  }),
              };
            }),
          } satisfies ParticipantPlan;
        }).pipe(mapSqlError());

      const lockRunRead = (eventId: string, runId: string) =>
        sql<{
          id: string;
        }>`SELECT id FROM mvp.allocation_run WHERE id = ${runId} AND event_id = ${eventId}`.pipe(
          Effect.flatMap((rows) =>
            rows[0] ? Effect.void : Effect.fail(fail.notFound('Zuteilungsversion')),
          ),
        );

      const move = (
        actor: OrganizerActor,
        input: {
          runId: string;
          revision: number;
          participantId: string;
          slotId: string;
          sessionId: string | null;
        },
      ) =>
        Effect.gen(function* () {
          const run = yield* lockRun(actor.eventId, input.runId);
          if (run.status !== 'draft') {
            return yield* Effect.fail(
              fail.phase(
                'Nur Entwürfe können bearbeitet werden. Erstelle eine Kopie als neuen Entwurf.',
              ),
            );
          }
          if (run.revision !== input.revision) return yield* Effect.fail(fail.stale());
          const { input: allocationInput } = yield* loadInput(actor.eventId, 'x');
          const participant = allocationInput.participants.find(
            (p) => p.id === input.participantId,
          );
          if (!participant) return yield* Effect.fail(fail.notFound('Teilnehmende Person'));
          if (!allocationInput.slots.some((s) => s.id === input.slotId)) {
            return yield* Effect.fail(fail.notFound('Zeitfenster'));
          }
          const assignments = yield* loadAssignments(input.runId);
          const others = assignments.filter(
            (a) => !(a.participantId === input.participantId && a.slotId === input.slotId),
          );
          let next = others;
          if (input.sessionId !== null) {
            const session = allocationInput.sessions.find((s) => s.id === input.sessionId);
            if (!session || session.slotId !== input.slotId) {
              return yield* Effect.fail(
                fail.invalid('Die Sitzung liegt nicht in diesem Zeitfenster.'),
              );
            }
            const rankIndex = participant.preferences.indexOf(session.topicId);
            next = [
              ...others,
              {
                participantId: input.participantId,
                sessionId: session.id,
                slotId: session.slotId,
                topicId: session.topicId,
                preferenceRank: rankIndex === -1 ? null : rankIndex + 1,
                source: 'manual',
              },
            ];
            // Same hard-constraint validator as generation and publication.
            const violations = validateAllocation(allocationInput, next).filter(
              (v) =>
                ('participantId' in v && v.participantId === input.participantId) ||
                ('sessionId' in v && v.sessionId === session.id),
            );
            if (violations.length > 0) {
              const v = violations[0];
              const message =
                v?.kind === 'over_capacity'
                  ? 'Die Sitzung ist voll.'
                  : v?.kind === 'duplicate_topic'
                    ? 'Dieses Thema ist der Person bereits zugeteilt.'
                    : v?.kind === 'blocked_slot'
                      ? 'Die Person ist in diesem Zeitfenster beim Politischen Markt.'
                      : v?.kind === 'time_conflict'
                        ? 'Die Sitzung überschneidet sich mit einer anderen Zuteilung.'
                        : 'Die Änderung verletzt eine Regel der Zuteilung.';
              return yield* Effect.fail(fail.conflict(message));
            }
          }
          yield* sql`DELETE FROM mvp.assignment WHERE run_id = ${input.runId}
            AND participant_id = ${input.participantId} AND slot_id = ${input.slotId}`;
          const added = next.find(
            (a) => a.participantId === input.participantId && a.slotId === input.slotId,
          );
          if (added) yield* insertAssignments(actor.eventId, input.runId, [added]);
          yield* sql`UPDATE mvp.allocation_run SET revision = revision + 1 WHERE id = ${input.runId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'allocation.moved', {
            version: run.version,
          });
          return { revision: run.revision + 1 };
        }).pipe(
          sql.withTransaction,
          mapSqlError('Die Zuteilung wurde gleichzeitig geändert. Bitte neu laden.'),
        );

      const publish = (actor: OrganizerActor, runId: string, revision: number) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.phase !== 'allocation_draft') {
            return yield* Effect.fail(
              fail.phase('Veröffentlichen ist nur im Zuteilungsentwurf möglich.'),
            );
          }
          const run = yield* lockRun(actor.eventId, runId);
          if (run.status !== 'draft')
            return yield* Effect.fail(fail.phase('Diese Version ist kein Entwurf.'));
          if (run.revision !== revision) return yield* Effect.fail(fail.stale());
          const { input, fingerprint } = yield* loadInput(actor.eventId, 'x');
          if (fingerprint !== run.inputFingerprint) {
            return yield* Effect.fail(
              fail.conflict(
                'Seit der Berechnung wurden Teilnehmende, Wünsche oder Sitzungen geändert. Bitte berechne eine neue Version.',
              ),
            );
          }
          const assignments = yield* loadAssignments(runId);
          if (validateAllocation(input, assignments).length > 0) {
            return yield* Effect.fail(
              fail.conflict(
                'Die Version verletzt harte Regeln und kann nicht veröffentlicht werden.',
              ),
            );
          }
          yield* sql`UPDATE mvp.allocation_run SET status = 'superseded'
            WHERE event_id = ${actor.eventId} AND status = 'published'`;
          yield* sql`UPDATE mvp.allocation_run SET status = 'published', published_at = now(),
            published_by = ${`user:${actor.userId}`}, revision = revision + 1 WHERE id = ${runId}`;
          yield* sql`UPDATE mvp.event SET phase = 'allocation_published', version = version + 1, updated_at = now()
            WHERE id = ${actor.eventId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'allocation.published', {
            version: run.version,
          });
        }).pipe(sql.withTransaction, mapSqlError());

      const copy = (actor: OrganizerActor, runId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.phase !== 'allocation_draft' && event.phase !== 'preferences_closed') {
            return yield* Effect.fail(
              fail.phase('Kopien sind nur vor der Veröffentlichung möglich.'),
            );
          }
          const source = yield* lockRun(actor.eventId, runId);
          const full = (yield* sql<{ seed: string; algorithm: string; diagnostics: unknown }>`
            SELECT seed, algorithm, diagnostics FROM mvp.allocation_run WHERE id = ${runId}`)[0];
          const version = yield* nextVersion(actor.eventId);
          const newId =
            (yield* sql<{ id: string }>`INSERT INTO mvp.allocation_run
              (event_id, version, status, algorithm, seed, input_fingerprint, diagnostics, created_by)
            VALUES (${actor.eventId}, ${version}, 'draft', ${full?.algorithm ?? ALGORITHM_ID}, ${full?.seed ?? 'copy'},
              ${source.inputFingerprint}, ${JSON.stringify(full?.diagnostics ?? [])}::jsonb, ${`user:${actor.userId}`})
            RETURNING id`)[0]?.id ?? '';
          yield* sql`INSERT INTO mvp.assignment (run_id, event_id, participant_id, session_id, slot_id, topic_id, preference_rank, source)
            SELECT ${newId}, event_id, participant_id, session_id, slot_id, topic_id, preference_rank, source
            FROM mvp.assignment WHERE run_id = ${runId}`;
          return { runId: newId, version };
        }).pipe(sql.withTransaction, mapSqlError());

      const remove = (actor: OrganizerActor, runId: string) =>
        Effect.gen(function* () {
          const run = yield* lockRun(actor.eventId, runId);
          if (run.status !== 'draft')
            return yield* Effect.fail(fail.phase('Nur Entwürfe können gelöscht werden.'));
          yield* sql`DELETE FROM mvp.allocation_run WHERE id = ${runId} AND event_id = ${actor.eventId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'allocation.deleted', {
            version: run.version,
          });
        }).pipe(sql.withTransaction, mapSqlError());

      const exportCsv = (eventId: string, runId: string, kind: 'sessions' | 'summary') =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const run = (yield* sql<{ version: number }>`SELECT version FROM mvp.allocation_run
            WHERE id = ${runId} AND event_id = ${eventId}`)[0];
          if (!run) return yield* Effect.fail(fail.notFound('Zuteilungsversion'));
          const tz = event.timeZone;
          if (kind === 'sessions') {
            const rows = yield* sql<{
              slot: string;
              startsAt: Date;
              endsAt: Date;
              room: string;
              topic: string;
              ref: string;
              label: string;
              school: string;
            }>`
              SELECT s.label AS slot, s.starts_at, s.ends_at, r.name AS room, t.title AS topic,
                p.ref, p.display_label AS label, sc.code AS school
              FROM mvp.assignment a JOIN mvp.session x ON x.id = a.session_id
              JOIN mvp.time_slot s ON s.id = x.slot_id JOIN mvp.room r ON r.id = x.room_id
              JOIN mvp.topic t ON t.id = x.topic_id JOIN mvp.participant p ON p.id = a.participant_id
              JOIN mvp.school sc ON sc.id = p.school_id
              WHERE a.run_id = ${runId} ORDER BY s.starts_at, r.code, sc.code, p.ref`;
            return {
              filename: `raumlisten-v${run.version}.csv`,
              content: toCsv([
                [
                  'Zeitfenster',
                  'Beginn',
                  'Ende',
                  'Raum',
                  'Thema',
                  'Referenz',
                  'Anzeigename',
                  'Schule',
                ],
                ...rows.map((r) => [
                  r.slot,
                  formatTime(r.startsAt.toISOString(), tz),
                  formatTime(r.endsAt.toISOString(), tz),
                  r.room,
                  r.topic,
                  r.ref,
                  r.label,
                  r.school,
                ]),
              ]),
            };
          }
          const d = yield* detail(eventId, runId);
          const slotLabel = new Map(d.slots.map((s) => [s.id, s.label]));
          const m = d.metrics;
          const ratio = (r: { count: number; of: number }) => `${r.count}/${r.of}`;
          return {
            filename: `zuteilung-zusammenfassung-v${run.version}.csv`,
            content: toCsv([
              ['Kennzahl', 'Wert'],
              ['Teilnehmende', m.participants],
              ['Wünsche abgegeben', ratio(m.responded)],
              ['Erstwunsch erfüllt (von Abgaben)', ratio(m.firstChoice)],
              ['Zweitwunsch erfüllt (von Abgaben mit 2+ Wünschen)', ratio(m.secondChoice)],
              ['Mindestens ein Wunsch erfüllt (von Abgaben)', ratio(m.anyChoice)],
              ['Vollständig zugeteilt', ratio(m.complete)],
              ['Teilweise zugeteilt', m.partiallyAssigned],
              ['Ohne Zuteilung', m.unassigned],
              ['Belegte Plätze', ratio(m.seats)],
              ['Regelverstöße', m.conflicts],
              [],
              ['Zeitfenster', 'Raum', 'Thema', 'Belegt', 'Plätze'],
              ...d.sessions.map((s) => [
                slotLabel.get(s.slotId) ?? '',
                s.room,
                s.topic,
                s.assigned,
                s.capacity,
              ]),
            ]),
          };
        }).pipe(mapSqlError());

      return AllocationService.of({
        loadInput,
        generate,
        runs,
        detail,
        participantPlan,
        move,
        publish,
        copy,
        remove,
        exportCsv,
      });
    }),
  );
}
