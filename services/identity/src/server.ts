import { requireAppEnvironment } from '@forumkit/config/runtime';
import { Effect } from 'effect';
import { Pool } from 'pg';
import { createAuth } from './auth';

const shutdownSignal = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return Effect.sync(() => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  });
});

const service = Effect.scoped(
  Effect.gen(function* () {
    const environment = yield* Effect.try({
      try: () => requireAppEnvironment(Bun.env['APP_ENV']),
      catch: () => new Error('APP_ENV must be development, test, or production'),
    });
    const connectionString = Bun.env['IDENTITY_DATABASE_URL'];
    if (!connectionString) {
      return yield* Effect.fail(new Error('IDENTITY_DATABASE_URL must be set'));
    }

    const pool = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Pool({
            connectionString,
            max: 4,
            idleTimeoutMillis: 30_000,
            connectionTimeoutMillis: 5_000,
            options: '-c search_path=identity',
          }),
      ),
      (database) =>
        Effect.tryPromise({
          try: () => database.end(),
          catch: () => new Error('Identity database pool shutdown failed'),
        }).pipe(Effect.ignore),
    );
    yield* Effect.tryPromise({
      try: () => pool.query('SELECT 1'),
      catch: () => new Error('Identity database connection failed'),
    });
    const auth = yield* Effect.try({
      try: () => createAuth(pool),
      catch: () => new Error('Identity authentication configuration is invalid'),
    });
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: '0.0.0.0',
          port: Number(Bun.env['IDENTITY_HTTP_PORT'] ?? 3001),
          fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === '/healthz') {
              return new Response('ok', {
                status: 200,
                headers: { 'cache-control': 'no-store' },
              });
            }
            return Effect.runPromise(
              Effect.match(
                Effect.tryPromise({
                  try: () => auth.handler(request),
                  catch: () => new Error('Identity request failed'),
                }),
                {
                  onSuccess: (response) => response,
                  onFailure: () => new Response('Identity service unavailable', { status: 500 }),
                },
              ),
            );
          },
        }),
      ),
      (httpServer) => Effect.sync(() => httpServer.stop(true)),
    );

    yield* Effect.sync(() =>
      console.info(
        JSON.stringify({
          event: 'identity.started',
          environment,
          port: server.port,
          email_password_authentication: false,
        }),
      ),
    );
    yield* shutdownSignal;
    yield* Effect.sync(() => console.info(JSON.stringify({ event: 'identity.stopped' })));
  }),
);

try {
  await Effect.runPromise(service);
} catch {
  console.error(
    JSON.stringify({ event: 'identity.startup.failed', error: 'Service startup failed' }),
  );
  throw new Error('Identity startup failed');
}
