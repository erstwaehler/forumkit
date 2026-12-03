import { Effect } from 'effect';
import { acquireProcess, waitForHttp } from './runtime';

const root = `${import.meta.dir}/../..`;
const port = '3012';
const baseUrl = `http://127.0.0.1:${port}`;

function verifyRouteIsNotFound(label: string, appEnv?: string): Effect.Effect<void, Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const processEnv = { ...Bun.env } as Record<string, string>;
      processEnv['HOST'] = '127.0.0.1';
      processEnv['PORT'] = port;
      if (appEnv === undefined) delete processEnv['APP_ENV'];
      else processEnv['APP_ENV'] = appEnv;
      yield* acquireProcess(() =>
        Bun.spawn(['bun', 'run', '--cwd', 'apps/web', 'start'], {
          cwd: root,
          env: processEnv,
          stdout: 'inherit',
          stderr: 'inherit',
        }),
      );
      const response = yield* waitForHttp(
        baseUrl,
        'Production web server did not start',
        () => true,
      );
      if (response.status !== 404) {
        return yield* Effect.fail(
          new Error(`Development status route was exposed with ${label} (HTTP ${response.status})`),
        );
      }
    }),
  );
}

const smoke = Effect.gen(function* () {
  yield* verifyRouteIsNotFound('APP_ENV=production', 'production');
  yield* verifyRouteIsNotFound('APP_ENV unset');
  yield* verifyRouteIsNotFound('APP_ENV invalid', 'invalid');
  yield* Effect.sync(() =>
    console.log(
      'Development status route returned HTTP 404 for production, unset, and invalid APP_ENV.',
    ),
  );
});

try {
  await Effect.runPromise(smoke);
} catch {
  console.error('Production web route smoke test failed.');
  throw new Error('Production web route smoke test failed');
}
