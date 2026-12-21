/**
 * Prepares the isolated e2e database (forumkit_mvp_test): reset, migrate, seed
 * the small synthetic fixture and write credentials to an owner-only file that
 * only the Playwright tests read. Never touches the demo database.
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { otherEvent, smallEvent } from '../src/domain/fixtures';
import { createAuth } from '../src/server/auth.server';
import { loadConfig, processEnv } from '../src/server/config.server';
import { runMigrations } from '../src/server/db.server';
import { makeAppLayer } from '../src/server/runtime.server';
import {
  bootstrapOrganizer,
  DEMO_ORGANIZATIONS,
  ensureOrganization,
  seedFixture,
} from '../src/server/seed.server';

const config = loadConfig({
  ...processEnv(),
  APP_ENV: 'test',
  MVP_DATABASE_URL: Bun.env['MVP_TEST_DATABASE_URL'],
});
if (config.databaseName !== 'forumkit_mvp_test')
  throw new Error('e2e setup only runs against forumkit_mvp_test');

await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP SCHEMA IF EXISTS mvp CASCADE`;
    yield* sql`DROP SCHEMA IF EXISTS auth CASCADE`;
    yield* sql`DROP TABLE IF EXISTS mvp_schema_migrations`;
    yield* runMigrations;
  }).pipe(Effect.provide(makeAppLayer(config, 2))),
);

const { auth, pool } = createAuth(config);
const organizer = await bootstrapOrganizer(auth, 'e2e-orga@demo.invalid', { resetPassword: true });
const other = await bootstrapOrganizer(auth, 'e2e-orga-sued@demo.invalid', {
  resetPassword: true,
  name: 'E2E Orga Süd',
});
await pool.end();

const { seeded, otherSeeded } = await Effect.runPromise(
  Effect.gen(function* () {
    const mainOrg = yield* ensureOrganization(DEMO_ORGANIZATIONS.main, organizer.userId);
    const otherOrg = yield* ensureOrganization(DEMO_ORGANIZATIONS.other, other.userId);
    const seeded = yield* seedFixture({
      fixture: smallEvent,
      organizerUserId: organizer.userId,
      organizationId: mainOrg,
      state: 'preferences_open',
      responseRate: 0.85,
      keepOpenPerSchool: 2,
    });
    const otherSeeded = yield* seedFixture({
      fixture: otherEvent,
      organizerUserId: other.userId,
      organizationId: otherOrg,
      state: 'draft',
      responseRate: 0,
      keepOpenPerSchool: 0,
    });
    return { seeded, otherSeeded };
  }).pipe(Effect.provide(makeAppLayer(config, 4))),
);

const dir = resolve(import.meta.dir, '..', '.local');
await mkdir(dir, { recursive: true, mode: 0o700 });
const file = join(dir, 'e2e.json');
await writeFile(
  file,
  JSON.stringify({
    organizer: { email: 'e2e-orga@demo.invalid', password: organizer.password },
    otherOrganizer: { email: 'e2e-orga-sued@demo.invalid', password: other.password },
    eventId: seeded.eventId,
    eventSlug: smallEvent.slug,
    otherEventSlug: otherEvent.slug,
    otherEventId: otherSeeded.eventId,
    scannerCode: seeded.scannerCode,
    infopointCode: seeded.infopointCode,
    participants: seeded.participantCodes.map((c) => ({
      ref: c.ref,
      code: c.code,
      submitted: c.submitted,
    })),
  }),
  { mode: 0o600 },
);
await chmod(file, 0o600);
console.info('e2e database prepared');
