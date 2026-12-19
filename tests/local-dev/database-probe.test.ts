import { expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';
import {
  type AuthenticationProbe,
  ensureCleanupOnFailure,
  isAuthenticationRejection,
  probeAuthentication,
} from '../../scripts/local-dev/database';
import { type Credentials, secret } from '../../scripts/local-dev/model';

test('authentication probes accept only PostgreSQL password rejection or its SCRAM challenge', () => {
  const wrongPassword: AuthenticationProbe = {
    accepted: false,
    code: '28P01',
    message: 'password authentication failed',
  };
  expect(isAuthenticationRejection(wrongPassword, 'wrong-password')).toBe(true);
  expect(
    isAuthenticationRejection(
      { accepted: false, code: 'ECONNREFUSED', message: 'connection refused' },
      'wrong-password',
    ),
  ).toBe(false);
  expect(
    isAuthenticationRejection({ accepted: false, message: 'timeout expired' }, 'wrong-password'),
  ).toBe(false);

  expect(
    isAuthenticationRejection(
      {
        accepted: false,
        message: 'SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a non-empty string',
      },
      undefined,
    ),
  ).toBe(true);
  expect(
    isAuthenticationRejection(
      { accepted: false, code: '42501', message: 'permission denied for database' },
      undefined,
    ),
  ).toBe(false);
});

test('failed setup cleanup runs after failure and interruption, but not after success', async () => {
  let cleanups = 0;
  const cleanup = Effect.sync(() => void cleanups++);
  await Effect.runPromise(ensureCleanupOnFailure(Effect.succeed('ready'), cleanup));
  expect(cleanups).toBe(0);

  await expect(
    Effect.runPromise(
      ensureCleanupOnFailure(Effect.fail(new Error('verification failed')), cleanup),
    ),
  ).rejects.toThrow('verification failed');
  expect(cleanups).toBe(1);

  await Effect.runPromise(
    Effect.gen(function* () {
      let started = false;
      const operation = Effect.sync(() => {
        started = true;
      }).pipe(Effect.andThen(Effect.never));
      const fiber = yield* ensureCleanupOnFailure(operation, cleanup).pipe(Effect.forkChild);
      while (!started) yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
    }),
  );
  expect(cleanups).toBe(2);
});

test('a failed probe keeps the driver error code instead of collapsing it to an unknown failure', async () => {
  // Reserve and release a loopback port so the probe hits a closed listener without PostgreSQL.
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const c = {
    admin: { host: '127.0.0.1', port: String(port), user: 'local', database: 'postgres' },
    app: { host: '127.0.0.1' },
  } as unknown as Credentials;
  const result = await Effect.runPromise(
    probeAuthentication(c, '127.0.0.1', 'fk_probe', 'fk_probe', secret()),
  );
  expect(result.accepted).toBe(false);
  if (result.accepted) return;
  expect(result.code).toBe('ECONNREFUSED');
  expect(result.message).not.toBe('Unknown PostgreSQL connection failure');
  expect(isAuthenticationRejection(result, 'wrong-password')).toBe(false);
});
