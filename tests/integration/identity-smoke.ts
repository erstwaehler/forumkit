import { Effect } from 'effect';
import { acquireProcess, waitForHttp } from './runtime';

const databaseUrl = Bun.env['IDENTITY_DATABASE_URL'];
if (!databaseUrl) {
  throw new Error('IDENTITY_DATABASE_URL must target an explicitly configured local test database');
}

const root = `${import.meta.dir}/../..`;
const port = '3011';
const baseUrl = `http://127.0.0.1:${port}`;

const smoke = Effect.scoped(
  Effect.gen(function* () {
    yield* acquireProcess(() =>
      Bun.spawn(['bun', 'run', '--cwd', 'services/identity', 'src/server.ts'], {
        cwd: root,
        env: {
          ...Bun.env,
          APP_ENV: 'test',
          IDENTITY_DATABASE_URL: databaseUrl,
          IDENTITY_HTTP_PORT: port,
          BETTER_AUTH_URL: baseUrl,
          TRUSTED_ORIGIN: 'http://127.0.0.1:3000',
        },
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    );
    yield* waitForHttp(`${baseUrl}/livez`, 'Identity Service did not become live');
    yield* waitForHttp(`${baseUrl}/readyz`, 'Identity Service did not become ready');
    const registration = yield* Effect.tryPromise({
      try: () =>
        fetch(`${baseUrl}/api/auth/sign-up/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Synthetic Test Account',
            email: 'forumkit-smoke@example.invalid',
            password: 'synthetic-test-password-not-for-reuse',
          }),
        }),
      catch: () => new Error('Identity registration security check failed'),
    });
    const body = yield* Effect.tryPromise({
      try: () => registration.json() as Promise<unknown>,
      catch: () => new Error('Identity registration response was not valid JSON'),
    });
    if (
      registration.status !== 400 ||
      typeof body !== 'object' ||
      body === null ||
      !('code' in body) ||
      body.code !== 'EMAIL_PASSWORD_SIGN_UP_DISABLED'
    ) {
      return yield* Effect.fail(
        new Error('Identity did not return the expected disabled-registration response'),
      );
    }
    yield* Effect.sync(() =>
      console.log(
        'Identity Service connected to PostgreSQL; public email/password registration stayed disabled.',
      ),
    );
  }),
);

await Effect.runPromise(smoke);
