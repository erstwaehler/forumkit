import { requireAppEnvironment } from '@forumkit/config/runtime';
import { Effect } from 'effect';
import { createAuth } from './auth';
import { createIdentityPool } from './database';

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
      createIdentityPool(connectionString, environment, 4),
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
    let ready = false;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: Bun.env['IDENTITY_HTTP_HOST'] ?? '0.0.0.0',
          port: Number(Bun.env['IDENTITY_HTTP_PORT'] ?? 3001),
          fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === '/livez') {
              return new Response('ok', {
                status: 200,
                headers: { 'cache-control': 'no-store' },
              });
            }
            if (url.pathname === '/readyz') {
              return new Response(ready ? 'ok' : 'not ready', {
                status: ready ? 200 : 503,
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
      (httpServer) =>
        Effect.tryPromise({
          try: async () => {
            ready = false;
            await httpServer.stop();
          },
          catch: () => new Error('Identity HTTP server shutdown failed'),
        }).pipe(Effect.ignore),
    );

    ready = true;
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
    ready = false;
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
