/**
 * 1,200-participant benchmark.
 *   1. Pure algorithm: 10 runs on the synthetic large fixture (in memory).
 *   2. End to end against the isolated test database (forumkit_mvp_test):
 *      seed → close preferences → AllocationService.generate (load, allocate,
 *      persist 2,400 assignments) → detail metrics.
 * Local only; never run against shared or public systems.
 */
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { allocate, validateAllocation } from '../src/domain/allocation';
import { largeEvent, syntheticPreferences } from '../src/domain/fixtures';
import { computeMetrics } from '../src/domain/metrics';
import { loadConfig, processEnv } from '../src/server/config.server';
import { runMigrations } from '../src/server/db.server';
import { makeAppLayer } from '../src/server/runtime.server';
import { ensureOrganization, seedFixture } from '../src/server/seed.server';
import { AllocationService } from '../src/server/services/allocation.server';
import { EventService } from '../src/server/services/structure.server';

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
const pct = (r: { count: number; of: number }) =>
  `${((r.count / Math.max(1, r.of)) * 100).toFixed(1)} % (${r.count}/${r.of})`;

// 1. Pure algorithm
const toMs = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return (h * 60 + m) * 60_000;
};
const people = largeEvent.schools.flatMap((s) =>
  Array.from({ length: s.size }, (_, i) => ({ id: `${s.code}-${i}` })),
);
const prefs = syntheticPreferences(
  people.map((p) => p.id),
  largeEvent.topics.map((t) => t.code),
  3,
  'bench',
  0.92,
);
const input = {
  slots: largeEvent.slots.map((s) => ({
    id: s.code,
    startsAt: toMs(s.start),
    endsAt: toMs(s.end),
  })),
  sessions: largeEvent.sessions.map(([t, r, s, c]) => ({
    id: `${t}@${r}@${s}`,
    topicId: t,
    slotId: s,
    capacity: c,
  })),
  participants: people.map((p) => ({
    id: p.id,
    preferences: prefs.get(p.id) ?? [],
    blockedSlotIds: [],
  })),
  assignmentCount: 2,
  seed: 'bench',
};
Bun.gc(true);
const heapBefore = process.memoryUsage().heapUsed;
const durations: number[] = [];
let result = allocate(input);
for (let i = 0; i < 10; i++) {
  const t0 = performance.now();
  result = allocate({ ...input, seed: `bench-${i}` });
  durations.push(performance.now() - t0);
}
const heapAfter = process.memoryUsage().heapUsed;
const metrics = computeMetrics(input, result.assignments);
durations.sort((a, b) => a - b);
console.info('## Pure algorithm (1,200 participants, 30 sessions, 3 slots, 2 rounds each)');
console.info(
  `runs: 10, median ${durations[5]?.toFixed(1)} ms, min ${durations[0]?.toFixed(1)} ms, max ${durations[9]?.toFixed(1)} ms`,
);
console.info(
  `heap delta across runs: ${mb(heapAfter - heapBefore)}, rss: ${mb(process.memoryUsage().rss)}`,
);
console.info(
  `hard-constraint violations: ${validateAllocation(input, result.assignments).length}, incomplete: ${result.unassigned.length}`,
);
console.info(
  `first choice ${pct(metrics.firstChoice)}, second ${pct(metrics.secondChoice)}, any ${pct(metrics.anyChoice)}, seats ${pct(metrics.seats)}`,
);

// 2. Database-backed run on the isolated test database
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
  const t0 = performance.now();
  const organizationId = yield* ensureOrganization(
    { slug: 'bench', name: 'Benchmark (synthetisch)' },
    'bench',
  );
  const seeded = yield* seedFixture({
    fixture: largeEvent,
    organizerUserId: 'bench',
    organizationId,
    state: 'preferences_open',
    responseRate: 0.92,
    keepOpenPerSchool: 0,
  });
  const seedMs = performance.now() - t0;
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
  const t1 = performance.now();
  const { runId } = yield* AllocationService.use((s) => s.generate(actor, 'bench'));
  const generateMs = performance.now() - t1;
  const t2 = performance.now();
  const detail = yield* AllocationService.use((s) => s.detail(seeded.eventId, runId));
  const detailMs = performance.now() - t2;
  return { seedMs, generateMs, detailMs, detail };
}).pipe(Effect.provide(makeAppLayer(config, 4)));

const db = await Effect.runPromise(program);
console.info('\n## Database-backed (forumkit_mvp_test, local PostgreSQL 17)');
console.info(`seed 1,200 participants + invitations + preferences: ${db.seedMs.toFixed(0)} ms`);
console.info(
  `generate (load input, allocate, validate, persist ${db.detail.run.assignments} assignments, 1 transaction): ${db.generateMs.toFixed(0)} ms (algorithm alone: ${db.detail.run.durationMs} ms)`,
);
console.info(`review detail incl. metrics from stored rows: ${db.detailMs.toFixed(0)} ms`);
console.info(
  `complete ${db.detail.metrics.complete.count}/${db.detail.metrics.complete.of}, violations ${db.detail.violations}, first choice ${pct(db.detail.metrics.firstChoice)}`,
);
console.info(`rss after: ${mb(process.memoryUsage().rss)}`);
