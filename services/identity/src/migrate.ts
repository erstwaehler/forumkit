import { requireAppEnvironment } from '@forumkit/config/runtime';
import { getMigrations } from 'better-auth/db/migration';
import { Effect } from 'effect';
import { Pool } from 'pg';
import { createAuth } from './auth';

const migration = Effect.scoped(
  Effect.gen(function* () {
    const environment = yield* Effect.try({
      try: () => requireAppEnvironment(Bun.env['APP_ENV']),
      catch: () => new Error('APP_ENV must be development, test, or production'),
    });
    const connectionString = Bun.env['IDENTITY_MIGRATION_DATABASE_URL'];
    if (!connectionString) {
      return yield* Effect.fail(new Error('IDENTITY_MIGRATION_DATABASE_URL must be set'));
    }

    const pool = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Pool({
            connectionString,
            max: 1,
            idleTimeoutMillis: 30_000,
            options: '-c search_path=identity',
          }),
      ),
      (database) =>
        Effect.tryPromise({
          try: () => database.end(),
          catch: () => new Error('Identity migration database shutdown failed'),
        }).pipe(Effect.ignore),
    );
    const auth = yield* Effect.try({
      try: () => createAuth(pool),
      catch: () => new Error('Identity authentication configuration is invalid'),
    });
    const migrations = yield* Effect.tryPromise({
      try: () => getMigrations(auth.options),
      catch: () => new Error('Could not read Better Auth migrations'),
    });
    yield* Effect.tryPromise({
      try: () => migrations.runMigrations(),
      catch: () => new Error('Identity database migration failed'),
    });
    yield* Effect.sync(() =>
      console.info(JSON.stringify({ event: 'identity.migrations.complete', environment })),
    );
  }),
);

try {
  await Effect.runPromise(migration);
} catch {
  console.error(JSON.stringify({ event: 'identity.migrations.failed', error: 'Migration failed' }));
  throw new Error('Identity migration failed');
}
