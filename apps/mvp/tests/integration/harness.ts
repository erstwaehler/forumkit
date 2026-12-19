/**
 * Integration harness: runs services against the isolated `forumkit_mvp_test`
 * database (MVP_TEST_DATABASE_URL), resetting the MVP schemas first.
 */
import { Effect, type Layer, ManagedRuntime } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import type { FixtureEvent } from '../../src/domain/fixtures';
import { loadConfig, processEnv } from '../../src/server/config.server';
import { runMigrations } from '../../src/server/db.server';
import { type AppServices, makeAppLayer } from '../../src/server/runtime.server';
import { ensureOrganization, seedFixture } from '../../src/server/seed.server';

export const testConfig = () =>
  loadConfig({
    ...processEnv(),
    APP_ENV: 'test',
    MVP_DATABASE_URL: Bun.env['MVP_TEST_DATABASE_URL'],
  });

export type TestRuntime = ManagedRuntime.ManagedRuntime<AppServices, unknown>;

export function makeRuntime(): TestRuntime {
  return ManagedRuntime.make(makeAppLayer(testConfig(), 12) as Layer.Layer<AppServices, unknown>);
}

export async function resetDatabase(runtime: TestRuntime) {
  await runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP SCHEMA IF EXISTS mvp CASCADE`;
      yield* sql`DROP SCHEMA IF EXISTS auth CASCADE`;
      yield* sql`DROP TABLE IF EXISTS mvp_schema_migrations`;
      yield* runMigrations;
    }),
  );
}

export async function createUser(runtime: TestRuntime, id: string) {
  await runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES (${id}, 'Test', ${`${id}@test.invalid`}, true, now(), now())`;
    }),
  );
}

export async function seed(
  runtime: TestRuntime,
  fixture: FixtureEvent,
  userId: string,
  responseRate = 0.9,
) {
  return runtime.runPromise(
    Effect.gen(function* () {
      // Each test user owns its own organization.
      const organizationId = yield* ensureOrganization(
        { slug: `org-${userId}`.toLowerCase(), name: `Org ${userId}` },
        userId,
      );
      return yield* seedFixture({
        fixture,
        organizerUserId: userId,
        organizationId,
        state: 'preferences_open',
        responseRate,
        keepOpenPerSchool: 2,
      });
    }),
  );
}

/** Small fixture variant with a different slug so two events coexist. */
export function variant(fixture: FixtureEvent, slug: string, perSchool: number): FixtureEvent {
  return {
    ...fixture,
    slug,
    name: `${fixture.name} (${slug})`,
    schools: fixture.schools.map((s) => ({ ...s, size: perSchool })),
  };
}

export const run = <A, E>(runtime: TestRuntime, effect: Effect.Effect<A, E, AppServices>) =>
  runtime.runPromise(effect);
export const runExit = <A, E>(runtime: TestRuntime, effect: Effect.Effect<A, E, AppServices>) =>
  runtime.runPromiseExit(effect);
