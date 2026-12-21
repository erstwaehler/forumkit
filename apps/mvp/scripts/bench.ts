/**
 * 1,200-participant benchmark for the joint planner (`joint-plan-v1`).
 *
 * In memory (deterministic, synthetic, uneven preferences, 6 schools of
 * different size, 23 rooms of 24–150 seats, 3 rounds, 24 topics, 2 discussions
 * per person, ~10% without wishes):
 *   A. realistic: topics may run up to 3× (organizer opt-in), lexicographic policy
 *   B. same input, weighted policy (10/6/3) – shows the policy trade-off
 *   C. strict default: every topic at most once → provably infeasible
 *   D. tight rooms: the hall and both large rooms unavailable → infeasible/incomplete
 *   E. baseline: the previous manual plan (rooms × rounds rotated) + allocate
 * Then end to end against the isolated test database (forumkit_mvp_test).
 *
 * This measures the batch time of ONE planning run on one machine. It is not a
 * measure of concurrent request capacity; no load test is run. Local only.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { allocate, validateAllocation } from '../src/domain/allocation';
import { largeEvent, syntheticPreferences } from '../src/domain/fixtures';
import { type PlanInput, plan, scoreOf, validatePlan } from '../src/domain/planner';
import { loadConfig, processEnv } from '../src/server/config.server';
import { runMigrations } from '../src/server/db.server';
import { makeAppLayer } from '../src/server/runtime.server';
import { ensureOrganization, seedFixture } from '../src/server/seed.server';
import { AllocationService } from '../src/server/services/allocation.server';
import { EventService } from '../src/server/services/structure.server';

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
const toMs = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return (h * 60 + m) * 60_000;
};

const people = largeEvent.schools.flatMap((s) =>
  Array.from({ length: s.size }, (_, i) => `${s.code}-${String(i + 1).padStart(4, '0')}`),
);
const prefs = syntheticPreferences(
  people,
  largeEvent.topics.map((t) => t.code),
  3,
  'bench',
  0.9,
);
const base: PlanInput = {
  slots: largeEvent.slots.map((s) => ({
    id: s.code,
    startsAt: toMs(s.start),
    endsAt: toMs(s.end),
  })),
  rooms: largeEvent.rooms.map((r) => ({
    id: r.code,
    capacity: r.capacity,
    unavailableSlotIds: [],
  })),
  topics: largeEvent.topics.map((t) => ({ id: t.code, maxOfferings: 3 })),
  participants: people.map((id) => ({ id, preferences: prefs.get(id) ?? [], blockedSlotIds: [] })),
  fixed: [],
  assignmentCount: 2,
  seed: 'bench',
  policy: { mode: 'lexicographic' },
  marketCapacity: null,
};

interface CaseResult {
  readonly name: string;
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly feasibility: string;
  readonly complete: string;
  readonly byRank: ReadonlyArray<number>;
  readonly firstBound: number;
  readonly withPreferences: number;
  readonly unmetWishPlaces: number;
  readonly withoutAnyWish: number;
  readonly offerings: number;
  readonly violations: number;
  readonly seats: string;
  readonly market: string;
  readonly diagnostics: ReadonlyArray<string>;
}

function runCase(name: string, input: PlanInput, runs = 5): CaseResult {
  const durations: number[] = [];
  let result = plan(input);
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    result = plan(input);
    durations.push(performance.now() - t0);
  }
  durations.sort((a, b) => a - b);
  const sessions = result.offerings.map((o) => ({
    id: o.id,
    topicId: o.topicId,
    slotId: o.slotId,
    capacity: o.capacity,
  }));
  const violations =
    validatePlan(input, result.offerings).length +
    validateAllocation(
      { slots: input.slots, sessions, participants: input.participants, assignmentCount: 2 },
      result.allocation.assignments,
    ).length;
  // Unmet wish places: of the (up to) 2 places a person with wishes could get
  // from their wishes, how many were not one of their wishes.
  const got = new Map<string, number>();
  for (const a of result.allocation.assignments) {
    if (a.preferenceRank !== null) got.set(a.participantId, (got.get(a.participantId) ?? 0) + 1);
  }
  const withWishes = input.participants.filter((p) => p.preferences.length > 0);
  const unmet = withWishes.reduce(
    (sum, p) => sum + Math.max(0, Math.min(2, p.preferences.length) - (got.get(p.id) ?? 0)),
    0,
  );
  const none = withWishes.filter((p) => (got.get(p.id) ?? 0) === 0).length;
  return {
    name,
    medianMs: durations[Math.floor(durations.length / 2)] ?? 0,
    minMs: durations[0] ?? 0,
    maxMs: durations[durations.length - 1] ?? 0,
    feasibility: result.feasibility,
    complete: `${result.score.complete}/${result.score.participants}`,
    byRank: result.score.byRank,
    firstBound: result.bounds.firstChoices,
    withPreferences: result.bounds.withPreferences,
    unmetWishPlaces: unmet,
    withoutAnyWish: none,
    offerings: result.offerings.length,
    violations,
    seats: `${result.allocation.assignments.length}/${result.offerings.reduce((x, o) => x + o.capacity, 0)}`,
    market: result.market.map((m) => m.atMarket).join('/'),
    diagnostics: [...new Set(result.diagnostics.map((d) => d.kind))],
  };
}

Bun.gc(true);
const heapBefore = process.memoryUsage().heapUsed;
const cases: CaseResult[] = [
  runCase('A realistic (repeats ≤3, lexicographic)', base),
  runCase('B realistic (repeats ≤3, weighted 10/6/3)', {
    ...base,
    policy: { mode: 'weighted', weights: [10, 6, 3] },
  }),
  runCase('C strict default (each topic once)', {
    ...base,
    topics: base.topics.map((t) => ({ ...t, maxOfferings: 1 })),
  }),
  runCase('D tight rooms (hall + large rooms unavailable)', {
    ...base,
    rooms: base.rooms.map((r) =>
      r.capacity >= 80 ? { ...r, unavailableSlotIds: base.slots.map((s) => s.id) } : r,
    ),
  }),
];
const heapAfter = process.memoryUsage().heapUsed;

// E. Baseline: the previous manual plan (no joint planning) with the same people.
const baselineSessions = largeEvent.sessions.map(([t, r, s, c]) => ({
  id: `${t}@${r}@${s}`,
  topicId: t,
  slotId: s,
  capacity: c,
}));
const b0 = performance.now();
const baseline = allocate({ ...base, sessions: baselineSessions });
const baselineMs = performance.now() - b0;
const baselineScore = scoreOf(base, baseline);
const baselineViolations = validateAllocation(
  { ...base, sessions: baselineSessions },
  baseline.assignments,
).length;

console.info(
  '# Joint planner benchmark (synthetic, 1,200 participants, local, one planning run per measurement)\n',
);
console.info(
  '| Case | Feasibility | Complete | 1st / 2nd / 3rd | 1st-choice bound | Unmet wish places | No wish met | Discussions | Seats used/offered | At market per round | Violations | Median (min–max) |',
);
console.info('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const c of cases) {
  console.info(
    `| ${c.name} | ${c.feasibility} | ${c.complete} | ${c.byRank.join(' / ')} | ${c.firstBound} of ${c.withPreferences} | ${c.unmetWishPlaces} | ${c.withoutAnyWish} | ${c.offerings} | ${c.seats} | ${c.market} | ${c.violations} | ${c.medianMs.toFixed(0)} ms (${c.minMs.toFixed(0)}–${c.maxMs.toFixed(0)}) |`,
  );
}
console.info(
  `| E baseline: previous manual plan + allocate | – | ${baselineScore.complete}/${baselineScore.participants} | ${baselineScore.byRank.join(' / ')} | – | – | – | ${baselineSessions.length} | – | – | ${baselineViolations} | ${baselineMs.toFixed(0)} ms |`,
);
for (const c of cases) {
  if (c.diagnostics.length > 0)
    console.info(`\n${c.name}: diagnostics ${c.diagnostics.join(', ')}`);
}
console.info(
  `\nheap delta across in-memory cases: ${mb(heapAfter - heapBefore)}, rss: ${mb(process.memoryUsage().rss)}`,
);

// Database-backed run on the isolated test database.
const config = loadConfig({
  ...processEnv(),
  APP_ENV: 'test',
  MVP_DATABASE_URL: Bun.env['MVP_TEST_DATABASE_URL'],
});
if (config.databaseName !== 'forumkit_mvp_test')
  throw new Error('benchmark DB phase only runs against forumkit_mvp_test');
const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP SCHEMA IF EXISTS mvp CASCADE`;
  yield* sql`DROP SCHEMA IF EXISTS auth CASCADE`;
  yield* sql`DROP TABLE IF EXISTS mvp_schema_migrations`;
  yield* runMigrations;
  yield* sql`INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
    VALUES ('bench', 'Bench', 'bench@demo.invalid', true, now(), now())`;
  const organizationId = yield* ensureOrganization(
    { slug: 'bench', name: 'Benchmark (synthetisch)' },
    'bench',
  );
  const s0 = performance.now();
  const seeded = yield* seedFixture({
    fixture: largeEvent,
    organizerUserId: 'bench',
    organizationId,
    state: 'preferences_open',
    responseRate: 0.9,
    keepOpenPerSchool: 0,
  });
  const seedMs = performance.now() - s0;
  const actor = {
    kind: 'organizer',
    userId: 'bench',
    eventId: seeded.eventId,
    role: 'owner',
  } as const;
  const structure = yield* EventService.use((s) => s.structure(seeded.eventId));
  yield* EventService.use((s) =>
    s.setPhase(actor, {
      eventId: seeded.eventId,
      version: structure.event.version,
      to: 'preferences_closed',
    }),
  );
  const g0 = performance.now();
  const { runId } = yield* AllocationService.use((s) => s.generate(actor, 'bench'));
  const generateMs = performance.now() - g0;
  const d0 = performance.now();
  const detail = yield* AllocationService.use((s) => s.detail(seeded.eventId, runId));
  const detailMs = performance.now() - d0;
  return { seedMs, generateMs, detailMs, detail };
}).pipe(Effect.provide(makeAppLayer(config, 4)));

const db = await Effect.runPromise(program);
console.info('\n## Database-backed (forumkit_mvp_test, local PostgreSQL 17)');
console.info(`seed 1,200 participants + links + preferences: ${db.seedMs.toFixed(0)} ms`);
console.info(
  `generate (load, plan, validate, persist ${db.detail.sessions.length} discussions + ${db.detail.run.assignments} assignments in 1 transaction): ${db.generateMs.toFixed(0)} ms (planner alone: ${db.detail.run.durationMs} ms)`,
);
console.info(`review detail incl. metrics from stored rows: ${db.detailMs.toFixed(0)} ms`);
console.info(
  `feasibility ${db.detail.summary?.feasibility}, complete ${db.detail.metrics.complete.count}/${db.detail.metrics.complete.of}, violations ${db.detail.violations}, 1st choices ${db.detail.summary?.score.byRank[0]} (bound ${db.detail.summary?.bounds.firstChoices})`,
);
console.info(`rss after: ${mb(process.memoryUsage().rss)}`);

const out = resolve(import.meta.dir, '..', '.local');
await mkdir(out, { recursive: true, mode: 0o700 });
await writeFile(
  join(out, 'bench-latest.json'),
  JSON.stringify(
    {
      at: new Date().toISOString(),
      cases,
      baseline: { score: baselineScore, violations: baselineViolations, ms: baselineMs },
      db: {
        seedMs: db.seedMs,
        generateMs: db.generateMs,
        detailMs: db.detailMs,
        plannerMs: db.detail.run.durationMs,
      },
    },
    null,
    2,
  ),
);
process.exit(0);
