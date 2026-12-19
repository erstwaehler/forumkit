import { expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';
import {
  type AuthenticationProbe,
  ensureCleanupOnFailure,
  isAuthenticationRejection,
  probeAuthentication,
  probeStatement,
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

const closedLoopbackPort = () => {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
};
const credentialsFor = (port: number) =>
  ({
    admin: { host: '127.0.0.1', port: String(port), user: 'local', database: 'postgres' },
    app: { host: '127.0.0.1' },
  }) as unknown as Credentials;

test('inherited PG* settings cannot break or redirect the probe, and are restored afterwards', async () => {
  const inherited = {
    PGSSLNEGOTIATION: 'direct',
    PGSSLMODE: 'require',
    PGOPTIONS: '-c search_path=elsewhere',
    PGREPLICATION: 'database',
    PGCLIENT_ENCODING: 'LATIN1',
  };
  const previous = Object.fromEntries(Object.keys(inherited).map((key) => [key, Bun.env[key]]));
  Object.assign(process.env, inherited);
  try {
    const result = await Effect.runPromise(
      probeAuthentication(
        credentialsFor(closedLoopbackPort()),
        '127.0.0.1',
        'fk_probe',
        'fk_probe',
        secret(),
      ),
    );
    // Reaching the transport proves the constructor did not throw on PGSSLNEGOTIATION=direct.
    expect(result).toMatchObject({ accepted: false, code: 'ECONNREFUSED' });
    for (const [key, value] of Object.entries(inherited)) expect(process.env[key]).toBe(value);
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test('a server that stops answering after startup yields a bounded, inconclusive probe', async () => {
  let closed = false;
  const ready = new Set<unknown>();
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        if (ready.has(socket)) return; // never answer queries
        ready.add(socket);
        const ok = new Uint8Array([0x52, 0, 0, 0, 8, 0, 0, 0, 0]); // AuthenticationOk
        const readyForQuery = new Uint8Array([0x5a, 0, 0, 0, 5, 0x49]); // ReadyForQuery (idle)
        socket.write(new Uint8Array([...ok, ...readyForQuery]));
      },
      close() {
        closed = true;
      },
    },
  });
  const started = Date.now();
  try {
    const result = await Effect.runPromise(
      probeAuthentication(
        credentialsFor(server.port),
        '127.0.0.1',
        'fk_probe',
        'fk_probe',
        secret(),
      ),
    );
    expect(result).toMatchObject({ accepted: false, phase: 'statement' });
    expect(isAuthenticationRejection(result, 'wrong-password')).toBe(false);
    expect(Date.now() - started).toBeLessThan(12_000);
    await Bun.sleep(100);
    expect(closed).toBe(true);
  } finally {
    server.stop(true);
  }
}, 20_000);

test('probe failures report whether they happened while connecting or in the statement', async () => {
  const refused = await Effect.runPromise(
    probeStatement(
      credentialsFor(closedLoopbackPort()),
      '127.0.0.1',
      'fk_probe',
      'fk_probe',
      secret(),
      'CREATE SCHEMA never_runs',
    ),
  );
  expect(refused).toMatchObject({ ok: false, code: 'ECONNREFUSED', phase: 'connect' });

  // A statement-phase 28P01 is not a password rejection; only the connect phase can prove one.
  expect(
    isAuthenticationRejection(
      { accepted: false, code: '28P01', message: 'statement failure', phase: 'statement' },
      'wrong-password',
    ),
  ).toBe(false);
  expect(
    isAuthenticationRejection(
      { accepted: false, code: '28P01', message: 'password rejected', phase: 'connect' },
      'wrong-password',
    ),
  ).toBe(true);
});
