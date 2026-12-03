import { Effect } from 'effect';
import { Pool, type PoolConfig } from 'pg';

export function loadPostgresSslConfig(
  connectionString: string,
  appEnv: string,
  caPath = Bun.env['DATABASE_TLS_CA_FILE'],
): Effect.Effect<PoolConfig['ssl'], Error> {
  if (appEnv !== 'production') return Effect.succeed(undefined);
  if (!caPath) {
    return Effect.fail(new Error('Production PostgreSQL connections require DATABASE_TLS_CA_FILE'));
  }

  let connectionUrl: URL;
  try {
    connectionUrl = new URL(connectionString);
  } catch {
    return Effect.fail(new Error('Identity database connection URL is invalid'));
  }
  const conflictingOptions = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert'];
  if (
    Array.from(connectionUrl.searchParams.keys()).some((key) =>
      conflictingOptions.includes(key.toLowerCase()),
    )
  ) {
    return Effect.fail(
      new Error('Production database URL TLS options must use DATABASE_TLS_CA_FILE'),
    );
  }

  return Effect.tryPromise({
    try: () => Bun.file(caPath).text(),
    catch: () => new Error('Could not read the configured PostgreSQL CA certificate'),
  }).pipe(Effect.map((ca) => ({ ca, rejectUnauthorized: true })));
}

export function createIdentityPool(
  connectionString: string,
  appEnv: string,
  max: number,
): Effect.Effect<Pool, Error> {
  return Effect.gen(function* () {
    const ssl = yield* loadPostgresSslConfig(connectionString, appEnv);
    return yield* Effect.try({
      try: () => {
        const pool = new Pool({
          connectionString,
          max,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
          options: '-c search_path=identity',
          ...(ssl === undefined ? {} : { ssl }),
        });
        pool.on('error', () => {
          console.error(JSON.stringify({ event: 'identity.database.idle_connection_error' }));
        });
        return pool;
      },
      catch: () => new Error('Identity database pool configuration is invalid'),
    });
  });
}
