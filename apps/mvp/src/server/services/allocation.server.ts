/**
 * AllocationService: generates, reviews, edits, publishes and exports
 * versioned allocation runs. Each run owns its plan (which topic in which
 * room and round, `mvp.run_session`) and its assignments. Planning happens
 * after voting with the pure `domain/planner.ts`; this service owns
 * persistence and transactions.
 *
 * Adapter boundary: `loadPlanInput` produces pseudonymous solver input
 * (opaque ids, ranked topic ids, rooms/capacities/availability, rounds,
 * repeat limits, fixed offerings, policy). A gRPC Solver client could replace
 * `plan()` without changing the UI or the persistence model; the
 * independent validators stay on this side.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {
  type AllocationInput,
  type Assignment,
  buildOverlap,
  validateAllocation,
} from '../../domain/allocation';
import { toCsv } from '../../domain/csv';
import { type DomainError, fail } from '../../domain/errors';
import { type AllocationMetrics, computeMetrics } from '../../domain/metrics';
import {
  assign,
  explainParticipant,
  type MissReason,
  marketLoad,
  type Offering,
  PLANNER_ID,
  type PlanDiagnostic,
  type PlanInput,
  type Policy,
  plan,
  type Score,
  scoreOf,
  validatePlan,
} from '../../domain/planner';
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

/** Stored with each run: what the planner reported (policy pending sign-off). */
export interface PlanSummary {
  readonly policy: Policy;
  readonly score: Score;
  readonly bounds: {
    readonly firstChoices: number;
    readonly withPreferences: number;
    readonly seatsRequired: number;
    readonly seatsAvailable: number;
  };
  readonly feasibility: 'complete' | 'incomplete' | 'provably_infeasible';
  readonly diagnostics: ReadonlyArray<PlanDiagnostic>;
  readonly effort: { readonly searchMoves: number; readonly evaluations: number };
  readonly edited: boolean;
}

export interface RunDetail {
  readonly run: RunSummary;
  readonly assignmentCount: number;
  readonly metrics: AllocationMetrics;
  readonly summary: PlanSummary | null;
  readonly violations: number;
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly topicId: string;
    readonly topic: string;
    readonly roomId: string;
    readonly room: string;
    readonly slotId: string;
    readonly assigned: number;
    readonly capacity: number;
    readonly source: 'solver' | 'fixed' | 'manual';
  }>;
  readonly slots: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly startsAt: string;
    readonly endsAt: string;
  }>;
  readonly rooms: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly capacity: number;
  }>;
  readonly topics: ReadonlyArray<{
    readonly id: string;
    readonly code: string;
    readonly title: string;
    readonly maxOfferings: number;
    readonly offered: number;
    readonly seats: number;
    readonly firstChoices: number;
    readonly firstServed: number;
  }>;
  readonly market: ReadonlyArray<{
    readonly slotId: string;
    readonly atMarket: number;
    readonly schools: number;
    readonly largestSchoolShare: number;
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
  readonly wishes: ReadonlyArray<{
    readonly rank: number;
    readonly topic: string;
    readonly got: boolean;
    readonly reason: MissReason | null;
  }>;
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

export type PlanEdit =
  | {
      readonly op: 'update';
      readonly sessionId: string;
      readonly topicId: string;
      readonly roomId: string;
      readonly slotId: string;
    }
  | {
      readonly op: 'add';
      readonly topicId: string;
      readonly roomId: string;
      readonly slotId: string;
    }
  | { readonly op: 'remove'; readonly sessionId: string };

interface LoadedInput {
  readonly input: PlanInput;
  readonly fingerprint: string;
}

interface StoredSession extends Offering {
  readonly source: 'solver' | 'fixed';
}

const planViolationMessage = (kind: string) =>
  ({
    room_double_booked: 'Der Raum ist in diesem Zeitfenster bereits belegt.',
    room_unavailable: 'Der Raum ist in diesem Zeitfenster nicht verfügbar.',
    over_room_capacity: 'Die Gesprächsrunde hat mehr Plätze als der Raum.',
    topic_offered_too_often: 'Das Thema wird öfter angeboten als erlaubt.',
    topic_repeated_in_overlapping_rounds: 'Das Thema läuft so zweimal gleichzeitig.',
    fixed_offering_missing: 'Eine feste Vorgabe fehlt im Plan.',
  })[kind] ?? 'Die Änderung verletzt eine Planungsregel.';

export class AllocationService extends Context.Service<
  AllocationService,
  {
    loadPlanInput(eventId: string, seed: string): Effect.Effect<LoadedInput, DomainError>;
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
    editPlan(
      actor: OrganizerActor,
      input: { runId: string; revision: number; edit: PlanEdit },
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

      const loadPlanInput = (eventId: string, seed: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const slots = yield* sql<{ id: string; startsAt: Date; endsAt: Date }>`
            SELECT id, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY id`;
          const rooms = yield* sql<{ id: string; capacity: number; unavailable: string[] | null }>`
            SELECT r.id, r.capacity, (SELECT array_agg(u.slot_id::text ORDER BY u.slot_id)
              FROM mvp.room_unavailability u WHERE u.room_id = r.id) AS unavailable
            FROM mvp.room r WHERE r.event_id = ${eventId} ORDER BY r.id`;
          const topics = yield* sql<{ id: string; maxOfferings: number }>`
            SELECT id, max_offerings FROM mvp.topic WHERE event_id = ${eventId} ORDER BY id`;
          const fixed = yield* sql<{ topicId: string; roomId: string; slotId: string }>`
            SELECT topic_id, room_id, slot_id FROM mvp.session WHERE event_id = ${eventId}
            ORDER BY slot_id, room_id`;
          const participants = yield* sql<{ id: string }>`
            SELECT p.id FROM mvp.participant p WHERE p.event_id = ${eventId} ORDER BY p.id`;
          const choices = yield* sql<{ participantId: string; topicId: string }>`
            SELECT participant_id, topic_id FROM mvp.preference_choice WHERE event_id = ${eventId}
            ORDER BY participant_id, rank`;
          const prefs = new Map<string, string[]>();
          for (const c of choices) {
            const list = prefs.get(c.participantId) ?? [];
            list.push(c.topicId);
            prefs.set(c.participantId, list);
          }
          const policy: Policy =
            event.solverPolicy === 'weighted'
              ? { mode: 'weighted', weights: [...event.rankWeights] }
              : { mode: 'lexicographic' };
          const input: PlanInput = {
            slots: slots.map((s) => ({
              id: s.id,
              startsAt: s.startsAt.getTime(),
              endsAt: s.endsAt.getTime(),
            })),
            rooms: rooms.map((r) => ({
              id: r.id,
              capacity: r.capacity,
              unavailableSlotIds: r.unavailable ?? [],
            })),
            topics,
            participants: participants.map((p) => ({
              id: p.id,
              preferences: prefs.get(p.id) ?? [],
              blockedSlotIds: [],
            })),
            fixed,
            assignmentCount: event.assignmentCount,
            seed,
            policy,
            marketCapacity: event.marketCapacity,
          };
          const fingerprint = sha256Hex(
            JSON.stringify({ ...input, seed: undefined, algorithm: PLANNER_ID }),
          );
          return { input, fingerprint };
        }).pipe(mapSqlError());

      const loadSessions = (runId: string) =>
        sql<StoredSession & { source: 'solver' | 'fixed' }>`
          SELECT id, topic_id, room_id, slot_id, capacity, source FROM mvp.run_session WHERE run_id = ${runId}
          ORDER BY slot_id, room_id`;

      const allocationInput = (
        input: PlanInput,
        sessions: ReadonlyArray<Pick<Offering, 'id' | 'topicId' | 'slotId' | 'capacity'>>,
      ): AllocationInput => ({
        slots: input.slots,
        sessions: sessions.map((s) => ({
          id: s.id,
          topicId: s.topicId,
          slotId: s.slotId,
          capacity: s.capacity,
        })),
        participants: input.participants,
        assignmentCount: input.assignmentCount,
        seed: input.seed,
      });

      const loadAssignments = (runId: string) =>
        sql<Assignment>`SELECT participant_id, session_id, slot_id, topic_id, preference_rank, source
          FROM mvp.assignment WHERE run_id = ${runId}`;

      const insertSessions = (eventId: string, runId: string, sessions: ReadonlyArray<Offering>) =>
        sessions.length === 0
          ? Effect.void
          : sql`INSERT INTO mvp.run_session (run_id, event_id, id, topic_id, room_id, slot_id, capacity, source)
              SELECT ${runId}::uuid, ${eventId}::uuid, x.id::uuid, x.t::uuid, x.r::uuid, x.s::uuid, x.c, x.o
              FROM jsonb_to_recordset(${JSON.stringify(
                sessions.map((o) => ({
                  id: o.id,
                  t: o.topicId,
                  r: o.roomId,
                  s: o.slotId,
                  c: o.capacity,
                  o: o.source,
                })),
              )}::jsonb) AS x(id text, t text, r text, s text, c int, o text)`.pipe(Effect.asVoid);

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
            seed: string;
            inputFingerprint: string;
            planSummary: Partial<PlanSummary>;
          }>`
            SELECT id, status, revision, version, seed, input_fingerprint, plan_summary FROM mvp.allocation_run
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

      /** Replaces planner string ids with fresh UUIDs (session ids are per run). */
      const withUuids = (
        offerings: ReadonlyArray<Offering>,
        assignments: ReadonlyArray<Assignment>,
      ) => {
        const ids = new Map(offerings.map((o) => [o.id, crypto.randomUUID()]));
        return {
          offerings: offerings.map((o) => ({ ...o, id: ids.get(o.id) ?? o.id })),
          assignments: assignments.map((a) => ({
            ...a,
            sessionId: ids.get(a.sessionId) ?? a.sessionId,
          })),
        };
      };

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
          const { input, fingerprint } = yield* loadPlanInput(actor.eventId, seed);
          if (
            input.participants.length === 0 ||
            input.rooms.length === 0 ||
            input.topics.length === 0
          ) {
            return yield* Effect.fail(fail.invalid('Es fehlen Teilnehmende, Räume oder Themen.'));
          }
          const started = performance.now();
          const result = plan(input);
          const durationMs = Math.round(performance.now() - started);
          const violations = [
            ...validatePlan(input, result.offerings),
            ...validateAllocation(
              allocationInput(input, result.offerings),
              result.allocation.assignments,
            ),
          ];
          if (violations.length > 0) {
            // Defensive: never persist a plan that breaks a hard constraint.
            return yield* Effect.die(new Error('planner produced hard-constraint violations'));
          }
          const summary: PlanSummary = {
            policy: input.policy,
            score: result.score,
            bounds: result.bounds,
            feasibility: result.feasibility,
            diagnostics: result.diagnostics,
            effort: result.effort,
            edited: false,
          };
          const stored = withUuids(result.offerings, result.allocation.assignments);
          const version = yield* nextVersion(actor.eventId);
          const runId =
            (yield* sql<{ id: string }>`INSERT INTO mvp.allocation_run
              (event_id, version, status, algorithm, seed, input_fingerprint, diagnostics, plan_summary, duration_ms, created_by)
            VALUES (${actor.eventId}, ${version}, 'draft', ${result.algorithm}, ${seed}, ${fingerprint},
              ${JSON.stringify(result.allocation.diagnostics)}::jsonb, ${JSON.stringify(summary)}::jsonb,
              ${durationMs}, ${`user:${actor.userId}`}) RETURNING id`)[0]?.id ?? '';
          yield* insertSessions(actor.eventId, runId, stored.offerings);
          yield* insertAssignments(actor.eventId, runId, stored.assignments);
          if (event.phase !== 'allocation_draft') {
            yield* sql`UPDATE mvp.event SET phase = 'allocation_draft', version = version + 1, updated_at = now()
              WHERE id = ${actor.eventId}`;
          }
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'allocation.generated', {
            version,
            sessions: stored.offerings.length,
            assignments: stored.assignments.length,
            complete: result.score.complete,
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
          const { fingerprint } = yield* loadPlanInput(eventId, 'x');
          return yield* summaries(eventId, fingerprint);
        }).pipe(mapSqlError());

      const allViolations = (
        input: PlanInput,
        sessions: ReadonlyArray<Offering>,
        assignments: ReadonlyArray<Assignment>,
      ) => [
        ...validatePlan(input, sessions),
        ...validateAllocation(allocationInput(input, sessions), assignments),
      ];

      const detail = (eventId: string, runId: string) =>
        Effect.gen(function* () {
          const { input, fingerprint } = yield* loadPlanInput(eventId, 'x');
          const run = (yield* summaries(eventId, fingerprint)).find((r) => r.id === runId);
          if (!run) return yield* Effect.fail(fail.notFound('Zuteilungsversion'));
          const sessions = yield* loadSessions(runId);
          const assignments = yield* loadAssignments(runId);
          const stored = (yield* sql<{ planSummary: Partial<PlanSummary> }>`
            SELECT plan_summary FROM mvp.allocation_run WHERE id = ${runId}`)[0]?.planSummary;
          const summary = stored && 'score' in stored ? (stored as PlanSummary) : null;
          const slots = yield* sql<{ id: string; label: string; startsAt: Date; endsAt: Date }>`
            SELECT id, label, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY starts_at`;
          const topicRows = yield* sql<{
            id: string;
            code: string;
            title: string;
            maxOfferings: number;
          }>`
            SELECT id, code, title, max_offerings FROM mvp.topic WHERE event_id = ${eventId} ORDER BY title`;
          const roomRows = yield* sql<{ id: string; name: string; capacity: number }>`
            SELECT id, name, capacity FROM mvp.room WHERE event_id = ${eventId} ORDER BY name`;
          const schoolOf = new Map(
            (yield* sql<{ id: string; schoolId: string }>`SELECT id, school_id FROM mvp.participant
              WHERE event_id = ${eventId}`).map((p) => [p.id, p.schoolId]),
          );
          const load = new Map<string, number>();
          const perParticipant = new Map<string, number>();
          const firstServed = new Map<string, number>();
          for (const a of assignments) {
            load.set(a.sessionId, (load.get(a.sessionId) ?? 0) + 1);
            perParticipant.set(a.participantId, (perParticipant.get(a.participantId) ?? 0) + 1);
            if (a.preferenceRank === 1)
              firstServed.set(a.topicId, (firstServed.get(a.topicId) ?? 0) + 1);
          }
          const firstChoices = new Map<string, number>();
          for (const p of input.participants) {
            const first = p.preferences[0];
            if (first) firstChoices.set(first, (firstChoices.get(first) ?? 0) + 1);
          }
          // Market groups per round: who has no discussion in that round, by school.
          const inSlot = new Map<string, Set<string>>();
          for (const a of assignments) {
            const set = inSlot.get(a.slotId) ?? new Set<string>();
            set.add(a.participantId);
            inSlot.set(a.slotId, set);
          }
          const market = slots.map((s) => {
            const busy = inSlot.get(s.id) ?? new Set<string>();
            const bySchool = new Map<string, number>();
            let atMarket = 0;
            for (const p of input.participants) {
              if (busy.has(p.id)) continue;
              atMarket++;
              const school = schoolOf.get(p.id) ?? '';
              bySchool.set(school, (bySchool.get(school) ?? 0) + 1);
            }
            const largest = Math.max(0, ...bySchool.values());
            return {
              slotId: s.id,
              atMarket,
              schools: bySchool.size,
              largestSchoolShare: atMarket === 0 ? 0 : largest / atMarket,
            };
          });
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
                  SELECT p.id AS participant_id, p.ref, coalesce(p.display_label, p.ref) AS label, s.code AS school_code
                  FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
                  WHERE p.id IN ${sql.in(incompleteIds.slice(0, 200))} ORDER BY s.code, p.ref`;
          const topicTitle = new Map(topicRows.map((t) => [t.id, t.title]));
          const roomName = new Map(roomRows.map((r) => [r.id, r.name]));
          const slotOrder = new Map(slots.map((s, i) => [s.id, i]));
          return {
            run,
            assignmentCount: input.assignmentCount,
            metrics: computeMetrics(allocationInput(input, sessions), assignments),
            summary,
            violations: allViolations(input, sessions, assignments).length,
            sessions: [...sessions]
              .sort(
                (a, b) =>
                  (slotOrder.get(a.slotId) ?? 0) - (slotOrder.get(b.slotId) ?? 0) ||
                  (roomName.get(a.roomId) ?? '').localeCompare(roomName.get(b.roomId) ?? ''),
              )
              .map((s) => ({
                id: s.id,
                topicId: s.topicId,
                topic: topicTitle.get(s.topicId) ?? '?',
                roomId: s.roomId,
                room: roomName.get(s.roomId) ?? '?',
                slotId: s.slotId,
                capacity: s.capacity,
                assigned: load.get(s.id) ?? 0,
                source: s.source,
              })),
            slots: slots.map((s) => ({
              id: s.id,
              label: s.label,
              startsAt: s.startsAt.toISOString(),
              endsAt: s.endsAt.toISOString(),
            })),
            rooms: roomRows,
            topics: topicRows.map((t) => ({
              ...t,
              offered: sessions.filter((s) => s.topicId === t.id).length,
              seats: sessions.filter((s) => s.topicId === t.id).reduce((x, s) => x + s.capacity, 0),
              firstChoices: firstChoices.get(t.id) ?? 0,
              firstServed: firstServed.get(t.id) ?? 0,
            })),
            market,
            incomplete: incomplete.map((p) => ({
              ...p,
              assigned: perParticipant.get(p.participantId) ?? 0,
            })),
            incompleteTotal: incompleteIds.length,
          } satisfies RunDetail;
        }).pipe(mapSqlError());

      const lockRunRead = (eventId: string, runId: string) =>
        sql<{
          id: string;
        }>`SELECT id FROM mvp.allocation_run WHERE id = ${runId} AND event_id = ${eventId}`.pipe(
          Effect.flatMap((rows) =>
            rows[0] ? Effect.void : Effect.fail(fail.notFound('Zuteilungsversion')),
          ),
        );

      const participantPlan = (eventId: string, runId: string, ref: string) =>
        Effect.gen(function* () {
          const p = (yield* sql<{
            id: string;
            ref: string;
            label: string;
            schoolCode: string;
          }>`
            SELECT p.id, p.ref, coalesce(p.display_label, p.ref) AS label, s.code AS school_code
            FROM mvp.participant p JOIN mvp.school s ON s.id = p.school_id
            WHERE p.event_id = ${eventId} AND p.ref = ${ref}`)[0];
          if (!p) return yield* Effect.fail(fail.notFound('Teilnehmende Person'));
          yield* lockRunRead(eventId, runId);
          const event = yield* loadEvent(sql, eventId);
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
            roomId: string;
            topic: string;
            room: string;
            capacity: number;
            used: number;
          }>`
            SELECT x.id, x.slot_id, x.topic_id, x.room_id, t.title AS topic, r.name AS room, x.capacity,
              (SELECT count(*)::int FROM mvp.assignment a WHERE a.run_id = ${runId} AND a.session_id = x.id) AS used
            FROM mvp.run_session x JOIN mvp.topic t ON t.id = x.topic_id JOIN mvp.room r ON r.id = x.room_id
            WHERE x.run_id = ${runId} ORDER BY r.name`;
          const mine = yield* sql<{
            slotId: string;
            sessionId: string;
            topicId: string;
            preferenceRank: number | null;
          }>`
            SELECT slot_id, session_id, topic_id, preference_rank FROM mvp.assignment
            WHERE run_id = ${runId} AND participant_id = ${p.id}`;
          const prefs = yield* sql<{ topicId: string; title: string }>`SELECT c.topic_id, t.title
            FROM mvp.preference_choice c JOIN mvp.topic t ON t.id = c.topic_id
            WHERE c.participant_id = ${p.id} ORDER BY c.rank`;
          const offerings: Offering[] = sessions.map((s) => ({
            id: s.id,
            topicId: s.topicId,
            roomId: s.roomId,
            slotId: s.slotId,
            capacity: s.capacity,
            source: 'solver',
          }));
          const wishes = explainParticipant(
            { id: p.id, preferences: prefs.map((x) => x.topicId), blockedSlotIds: [] },
            offerings,
            mine,
            new Map(sessions.map((s) => [s.id, s.used])),
            overlap,
            event.assignmentCount,
          ).map((w) => ({
            rank: w.rank,
            topic: prefs.find((x) => x.topicId === w.topicId)?.title ?? '?',
            got: w.got,
            reason: w.reason,
          }));
          const prefIds = prefs.map((x) => x.topicId);
          return {
            participant: { id: p.id, ref: p.ref, label: p.label, schoolCode: p.schoolCode },
            wishes,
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
                market: !current,
                current: current
                  ? { sessionId: current.sessionId, rank: current.preferenceRank }
                  : null,
                options: sessions
                  .filter((s) => s.slotId === slot.id)
                  .map((s) => {
                    const remaining = s.capacity - s.used + (current?.sessionId === s.id ? 1 : 0);
                    const blockedReason = conflict
                      ? 'Zeitkonflikt'
                      : otherTopics.has(s.topicId)
                        ? 'Thema bereits zugeteilt'
                        : remaining <= 0
                          ? 'Voll'
                          : null;
                    const index = prefIds.indexOf(s.topicId);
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

      const requireDraft = (run: { status: string; revision: number }, revision: number) =>
        run.status !== 'draft'
          ? Effect.fail(
              fail.phase(
                'Nur Entwürfe können bearbeitet werden. Erstelle eine Kopie als neuen Entwurf.',
              ),
            )
          : run.revision !== revision
            ? Effect.fail(fail.stale())
            : Effect.void;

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
          yield* requireDraft(run, input.revision);
          const { input: planInput } = yield* loadPlanInput(actor.eventId, 'x');
          const participant = planInput.participants.find((p) => p.id === input.participantId);
          if (!participant) return yield* Effect.fail(fail.notFound('Teilnehmende Person'));
          if (!planInput.slots.some((s) => s.id === input.slotId)) {
            return yield* Effect.fail(fail.notFound('Zeitfenster'));
          }
          const sessions = yield* loadSessions(input.runId);
          const assignments = yield* loadAssignments(input.runId);
          const others = assignments.filter(
            (a) => !(a.participantId === input.participantId && a.slotId === input.slotId),
          );
          let next = others;
          if (input.sessionId !== null) {
            const session = sessions.find((s) => s.id === input.sessionId);
            if (!session || session.slotId !== input.slotId) {
              return yield* Effect.fail(
                fail.invalid('Die Gesprächsrunde liegt nicht in diesem Zeitfenster.'),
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
            const violations = validateAllocation(
              allocationInput(planInput, sessions),
              next,
            ).filter(
              (v) =>
                ('participantId' in v && v.participantId === input.participantId) ||
                ('sessionId' in v && v.sessionId === session.id),
            );
            if (violations.length > 0) {
              const v = violations[0];
              const message =
                v?.kind === 'over_capacity'
                  ? 'Die Gesprächsrunde ist voll.'
                  : v?.kind === 'duplicate_topic'
                    ? 'Dieses Thema ist der Person bereits zugeteilt.'
                    : v?.kind === 'time_conflict'
                      ? 'Die Gesprächsrunde überschneidet sich mit einer anderen Zuteilung.'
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

      /**
       * Edits the plan of a draft (change/add/remove a discussion), validates it
       * and reassigns all participants deterministically with the run's seed.
       * Manual moves in this draft are replaced by the new assignment.
       */
      const editPlan = (
        actor: OrganizerActor,
        input: { runId: string; revision: number; edit: PlanEdit },
      ) =>
        Effect.gen(function* () {
          const run = yield* lockRun(actor.eventId, input.runId);
          yield* requireDraft(run, input.revision);
          const { input: planInput } = yield* loadPlanInput(actor.eventId, run.seed);
          const current = yield* loadSessions(input.runId);
          const room = (id: string) => planInput.rooms.find((r) => r.id === id);
          const edit = input.edit;
          let next: Offering[];
          if (edit.op === 'remove') {
            if (!current.some((s) => s.id === edit.sessionId)) {
              return yield* Effect.fail(fail.notFound('Gesprächsrunde'));
            }
            next = current.filter((s) => s.id !== edit.sessionId);
          } else {
            const target = room(edit.roomId);
            if (!target || !planInput.topics.some((t) => t.id === edit.topicId)) {
              return yield* Effect.fail(fail.notFound('Raum oder Thema'));
            }
            if (!planInput.slots.some((s) => s.id === edit.slotId)) {
              return yield* Effect.fail(fail.notFound('Zeitfenster'));
            }
            const changed: Offering = {
              id: edit.op === 'update' ? edit.sessionId : crypto.randomUUID(),
              topicId: edit.topicId,
              roomId: edit.roomId,
              slotId: edit.slotId,
              capacity: target.capacity,
              source: 'solver',
            };
            if (edit.op === 'update') {
              if (!current.some((s) => s.id === edit.sessionId)) {
                return yield* Effect.fail(fail.notFound('Gesprächsrunde'));
              }
              next = current.map((s) =>
                s.id === edit.sessionId
                  ? { ...changed, source: s.source === 'fixed' ? 'fixed' : 'solver' }
                  : s,
              );
            } else next = [...current, changed];
          }
          const planViolations = validatePlan(planInput, next);
          if (planViolations.length > 0) {
            return yield* Effect.fail(
              fail.conflict(planViolationMessage(planViolations[0]?.kind ?? '')),
            );
          }
          const allocation = assign(planInput, next);
          if (
            validateAllocation(allocationInput(planInput, next), allocation.assignments).length > 0
          ) {
            return yield* Effect.die(new Error('reassignment produced hard-constraint violations'));
          }
          const score = scoreOf(planInput, allocation);
          const previous = run.planSummary as Partial<PlanSummary>;
          const market = marketLoad(planInput, allocation);
          const summary = {
            ...previous,
            score,
            edited: true,
            feasibility:
              previous.feasibility === 'provably_infeasible'
                ? 'provably_infeasible'
                : score.complete === planInput.participants.length
                  ? 'complete'
                  : 'incomplete',
            diagnostics: [
              ...(previous.diagnostics ?? []).filter((d) => d.kind !== 'market_over_capacity'),
              ...(planInput.marketCapacity === null
                ? []
                : market
                    .filter((m) => m.atMarket > (planInput.marketCapacity ?? Infinity))
                    .map((m) => ({
                      kind: 'market_over_capacity' as const,
                      slotId: m.slotId,
                      atMarket: m.atMarket,
                      capacity: planInput.marketCapacity ?? 0,
                    }))),
            ],
          };
          yield* sql`DELETE FROM mvp.assignment WHERE run_id = ${input.runId}`;
          yield* sql`DELETE FROM mvp.run_session WHERE run_id = ${input.runId}`;
          yield* insertSessions(actor.eventId, input.runId, next);
          yield* insertAssignments(actor.eventId, input.runId, allocation.assignments);
          yield* sql`UPDATE mvp.allocation_run SET revision = revision + 1,
            plan_summary = ${JSON.stringify(summary)}::jsonb WHERE id = ${input.runId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, `allocation.plan.${edit.op}`, {
            version: run.version,
          });
          return { revision: run.revision + 1 };
        }).pipe(
          sql.withTransaction,
          mapSqlError('Der Plan wurde gleichzeitig geändert. Bitte neu laden.'),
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
          const { input, fingerprint } = yield* loadPlanInput(actor.eventId, 'x');
          if (fingerprint !== run.inputFingerprint) {
            return yield* Effect.fail(
              fail.conflict(
                'Seit der Berechnung wurden Teilnehmende, Wünsche, Räume oder Themen geändert. Bitte berechne eine neue Version.',
              ),
            );
          }
          const sessions = yield* loadSessions(runId);
          const assignments = yield* loadAssignments(runId);
          if (allViolations(input, sessions, assignments).length > 0) {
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
              (event_id, version, status, algorithm, seed, input_fingerprint, diagnostics, plan_summary, created_by)
            VALUES (${actor.eventId}, ${version}, 'draft', ${full?.algorithm ?? PLANNER_ID}, ${full?.seed ?? 'copy'},
              ${source.inputFingerprint}, ${JSON.stringify(full?.diagnostics ?? [])}::jsonb,
              ${JSON.stringify(source.planSummary ?? {})}::jsonb, ${`user:${actor.userId}`})
            RETURNING id`)[0]?.id ?? '';
          yield* sql`INSERT INTO mvp.run_session (run_id, event_id, id, topic_id, room_id, slot_id, capacity, source)
            SELECT ${newId}, event_id, id, topic_id, room_id, slot_id, capacity, source
            FROM mvp.run_session WHERE run_id = ${runId}`;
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
          const names = event.collectNames;
          if (kind === 'sessions') {
            const rows = yield* sql<{
              slot: string;
              startsAt: Date;
              endsAt: Date;
              room: string;
              topic: string;
              ref: string;
              label: string | null;
              school: string;
            }>`
              SELECT s.label AS slot, s.starts_at, s.ends_at, r.name AS room, t.title AS topic,
                p.ref, p.display_label AS label, sc.code AS school
              FROM mvp.assignment a JOIN mvp.run_session x ON x.run_id = a.run_id AND x.id = a.session_id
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
                  ...(names ? ['Name'] : []),
                  'Schule',
                ],
                ...rows.map((r) => [
                  r.slot,
                  formatTime(r.startsAt.toISOString(), tz),
                  formatTime(r.endsAt.toISOString(), tz),
                  r.room,
                  r.topic,
                  r.ref,
                  ...(names ? [r.label ?? ''] : []),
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
              ['Obergrenze Erstwünsche', d.summary?.bounds.firstChoices ?? ''],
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
        loadPlanInput,
        generate,
        runs,
        detail,
        participantPlan,
        move,
        editPlan,
        publish,
        copy,
        remove,
        exportCsv,
      });
    }),
  );
}
