import { Effect } from 'effect';
import { Pool } from 'pg';

function urlForDatabase(connectionString: string, database: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('Database boundary smoke test requires valid local database URLs');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Database boundary smoke test requires PostgreSQL URLs');
  }
  url.pathname = `/${database}`;
  return url.toString();
}

function hasExpectedPermissionError(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === '42501';
}

function assertConnectionDenied(
  label: string,
  connectionString: string,
): Effect.Effect<void, Error, never> {
  return Effect.scoped(
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Pool({
              connectionString,
              max: 1,
              connectionTimeoutMillis: 5_000,
            }),
        ),
        (database) =>
          Effect.tryPromise({
            try: () => database.end(),
            catch: () => new Error('Database boundary test pool shutdown failed'),
          }).pipe(Effect.ignore),
      );
      pool.on('error', () => undefined);

      const denied = yield* Effect.tryPromise({
        try: async () => {
          try {
            const client = await pool.connect();
            client.release();
            return false;
          } catch (cause) {
            if (hasExpectedPermissionError(cause)) return true;
            throw cause;
          }
        },
        catch: () => new Error('Database boundary connection check failed'),
      });
      if (!denied) {
        return yield* Effect.fail(new Error(`Database role isolation failed: ${label}`));
      }
      yield* Effect.sync(() =>
        console.info(`Verified PostgreSQL denied cross-service access: ${label}`),
      );
    }),
  );
}

const coreUrl = Bun.env['CORE_DATABASE_URL'];
const identityUrl = Bun.env['IDENTITY_DATABASE_URL'];
if (!coreUrl || !identityUrl) {
  throw new Error(
    'Set CORE_DATABASE_URL and IDENTITY_DATABASE_URL to configured local test databases',
  );
}

await Effect.runPromise(
  Effect.all(
    [
      assertConnectionDenied(
        'Identity role to Core database',
        urlForDatabase(identityUrl, 'forumkit_core'),
      ),
      assertConnectionDenied(
        'Core role to Identity database',
        urlForDatabase(coreUrl, 'forumkit_identity'),
      ),
    ],
    { concurrency: 'unbounded' },
  ),
);
