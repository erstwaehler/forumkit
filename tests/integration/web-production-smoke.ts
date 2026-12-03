import { Effect } from 'effect';
import { acquireProcess, waitForHttp } from './runtime';

const root = `${import.meta.dir}/../..`;
const port = '3012';
const baseUrl = `http://127.0.0.1:${port}`;

const smoke = Effect.scoped(
  Effect.gen(function* () {
    yield* acquireProcess(() =>
      Bun.spawn(['bun', 'run', '--cwd', 'apps/web', 'start'], {
        cwd: root,
        env: {
          ...Bun.env,
          APP_ENV: 'production',
          HOST: '127.0.0.1',
          PORT: port,
        },
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    );
    const response = yield* waitForHttp(baseUrl, 'Production web server did not start', () => true);
    if (response.status !== 404) {
      return yield* Effect.fail(
        new Error(`Development status route was exposed in production (HTTP ${response.status})`),
      );
    }
    yield* Effect.sync(() =>
      console.log(
        'Production web server started and returned HTTP 404 for the development-only status route.',
      ),
    );
  }),
);

try {
  await Effect.runPromise(smoke);
} catch {
  console.error('Production web route smoke test failed.');
  throw new Error('Production web route smoke test failed');
}
