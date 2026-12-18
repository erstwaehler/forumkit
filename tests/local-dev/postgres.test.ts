// Live PostgreSQL checks against throwaway clusters in /tmp with synthetic data only.
// Requires initdb, pg_ctl and psql on PATH (see docs/operations/local-development.md).
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { bootstrap, verifyAuthentication } from '../../scripts/local-dev/database';
import {
  type Credentials,
  databaseName,
  instanceId,
  roleName,
  secret,
} from '../../scripts/local-dev/model';
import { execute } from '../../scripts/local-dev/runtime';

const available = Boolean(Bun.which('initdb') && Bun.which('pg_ctl') && Bun.which('psql'));
const user = Bun.env['USER'] ?? 'postgres';
const clusters: { data: string; directory: string }[] = [];
const scratch = await realpath(await mkdtemp('/tmp/fkpg-'));

const freePort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
};
const ipv6Available = (() => {
  try {
    Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } }).stop(true);
    return true;
  } catch {
    return false;
  }
})();
const run = (args: string[], input?: string) => {
  const result = Bun.spawnSync(args, {
    env: { PATH: Bun.env['PATH'] ?? '', HOME: Bun.env['HOME'] ?? '', LANG: 'C' },
    stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} failed: ${result.stderr.toString().slice(0, 300)}`);
  return result.stdout.toString();
};

async function createCluster(options: {
  hostAuth: 'scram-sha-256' | 'trust';
  listen: string;
  logStatement?: string;
}) {
  const directory = await mkdtemp(join(scratch, 'c-'));
  const data = join(directory, 'data');
  const socket = join(directory, 'socket');
  const port = freePort();
  run([
    'initdb',
    '-D',
    data,
    '--username',
    user,
    '--auth-local=peer',
    `--auth-host=${options.hostAuth}`,
    '--encoding=UTF8',
    '--no-locale',
  ]);
  run(['mkdir', '-m', '700', socket]);
  await writeFile(
    join(data, 'postgresql.conf'),
    `${await readFile(join(data, 'postgresql.conf'), 'utf8')}
listen_addresses = '${options.listen}'
port = ${port}
unix_socket_directories = '${socket}'
password_encryption = 'scram-sha-256'
log_statement = '${options.logStatement ?? 'none'}'
log_connections = off
`,
  );
  run(['pg_ctl', '-D', data, '-l', join(directory, 'server.log'), '-w', '-t', '60', 'start']);
  clusters.push({ data, directory });
  const root = join(directory, 'worktree');
  run(['mkdir', root]);
  const credentials: Credentials = {
    version: 2,
    root,
    id: instanceId(root),
    admin: { host: socket, port: String(port), user, database: 'postgres' },
    app: { host: '127.0.0.1' },
    passwords: {
      core_app: secret(),
      core_migrator: secret(),
      identity_app: secret(),
      identity_migrator: secret(),
    },
    authSecret: secret(),
  };
  const admin = (sql: string) =>
    run([
      'psql',
      '-X',
      '-At',
      '-h',
      socket,
      '-p',
      String(port),
      '-U',
      user,
      '-d',
      'postgres',
      '-c',
      sql,
    ]);
  return { credentials, log: join(directory, 'server.log'), admin };
}
afterAll(async () => {
  for (const { data } of clusters) Bun.spawnSync(['pg_ctl', '-D', data, '-m', 'immediate', 'stop']);
  await rm(scratch, { recursive: true, force: true });
});
const attempt = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));
const login = (
  c: Credentials,
  service: 'core' | 'identity',
  kind: 'app' | 'migrator',
  password?: string,
) =>
  Effect.runPromise(
    execute(['psql', '-X', '-w', '-At', '-c', 'SELECT current_user'], {
      env: {
        PATH: Bun.env['PATH'] ?? '',
        PGHOST: c.app.host,
        PGPORT: c.admin.port,
        PGUSER: roleName(c, service, kind),
        PGDATABASE: databaseName(c, service),
        PGPASSFILE: '/nonexistent/forumkit-no-pgpass',
        ...(password === undefined ? {} : { PGPASSWORD: password }),
      },
      quiet: true,
    }),
  );

test.skipIf(!available)(
  'SCRAM provisioning authenticates, rejects wrong and missing passwords, and keeps secrets out of the statement log',
  async () => {
    const cluster = await createCluster({
      hostAuth: 'scram-sha-256',
      listen: '127.0.0.1',
      logStatement: 'all',
    });
    const c = cluster.credentials;
    // Inherited libpq settings (a remote host, a bad password, a service) must have no effect.
    const inherited = {
      PGHOST: '203.0.113.9',
      PGPASSWORD: 'inherited-secret',
      PGSERVICE: 'remote',
    };
    Object.assign(Bun.env, inherited);
    try {
      await Effect.runPromise(bootstrap(c));
      await Effect.runPromise(bootstrap(c)); // idempotent
    } finally {
      for (const key of Object.keys(inherited)) delete Bun.env[key];
    }
    // The server accepts the plaintext passwords against verifiers computed by the runner.
    for (const service of ['core', 'identity'] as const)
      for (const kind of ['app', 'migrator'] as const) {
        const role = roleName(c, service, kind);
        const ok = await login(c, service, kind, c.passwords[`${service}_${kind}`]);
        expect(ok.stdout.trim()).toBe(role);
        expect((await login(c, service, kind, secret())).code).not.toBe(0);
        expect((await login(c, service, kind)).code).not.toBe(0);
        expect(
          cluster
            .admin(
              `SELECT rolpassword ~ '^SCRAM-SHA-256.4096:' FROM pg_authid WHERE rolname='${role}'`,
            )
            .trim(),
        ).toBe('t');
      }
    // The server really logged statements (control), but the role statements that carry the
    // verifiers were suppressed, and no password or verifier appears anywhere. Boolean checks keep
    // a failure from printing log content.
    const log = await readFile(cluster.log, 'utf8');
    const has = (text: string) => log.includes(text);
    expect(has('CREATE DATABASE')).toBe(true);
    expect(has('ALTER ROLE')).toBe(false);
    expect(has('SCRAM-SHA-256$')).toBe(false);
    expect(has('PASSWORD')).toBe(false);
    expect(Object.values(c.passwords).some(has)).toBe(false);
    expect(has(c.authSecret)).toBe(false);
    expect(has('inherited-secret')).toBe(false);
    // Rotation: the old password stops working and the new one works.
    const rotated: Credentials = { ...c, passwords: { ...c.passwords, core_app: secret() } };
    await Effect.runPromise(bootstrap(rotated));
    expect((await login(c, 'core', 'app', c.passwords.core_app)).code).not.toBe(0);
    expect((await login(rotated, 'core', 'app', rotated.passwords.core_app)).code).toBe(0);
  },
  120_000,
);

test.skipIf(!available)(
  'a server that does not enforce passwords (trust) is rejected and its generated roles are disabled',
  async () => {
    const cluster = await createCluster({ hostAuth: 'trust', listen: '127.0.0.1' });
    const c = cluster.credentials;
    const failure = await attempt(bootstrap(c));
    expect(failure.message).toMatch(
      /accepted a wrong password|does not enforce password authentication/,
    );
    for (const password of Object.values(c.passwords))
      expect(failure.message).not.toContain(password);
    for (const service of ['core', 'identity'] as const)
      for (const kind of ['app', 'migrator'] as const)
        expect(
          cluster
            .admin(`SELECT rolcanlogin FROM pg_roles WHERE rolname='${roleName(c, service, kind)}'`)
            .trim(),
        ).toBe('f');
    // The probe on its own also reports the violation for already provisioned roles.
    expect((await attempt(verifyAuthentication(c))).message).toMatch(/could not connect|accepted/);
  },
  120_000,
);

test.skipIf(!available)(
  'an application listener the server does not serve is rejected before any DDL',
  async () => {
    const cluster = await createCluster({ hostAuth: 'scram-sha-256', listen: '127.0.0.1' });
    const c: Credentials = { ...cluster.credentials, app: { host: '::1' } };
    const failure = await attempt(bootstrap(c));
    expect(failure.message).toContain('does not listen on ::1');
    expect(cluster.admin(`SELECT count(*) FROM pg_roles WHERE rolname LIKE 'fk_%'`).trim()).toBe(
      '0',
    );
  },
  120_000,
);

test.skipIf(!available || !ipv6Available)(
  'a socket admin can use an IPv6 loopback application listener',
  async () => {
    const cluster = await createCluster({ hostAuth: 'scram-sha-256', listen: '::1' });
    const c: Credentials = { ...cluster.credentials, app: { host: '::1' } };
    await Effect.runPromise(bootstrap(c));
    const ok = await login(c, 'identity', 'app', c.passwords.identity_app);
    expect(ok.stdout.trim()).toBe(roleName(c, 'identity', 'app'));
    expect((await login(c, 'identity', 'app', secret())).code).not.toBe(0);
  },
  120_000,
);

test.skipIf(!available)(
  'a wildcard or remote listener and a hostile admin host are refused before any statement',
  async () => {
    const cluster = await createCluster({ hostAuth: 'scram-sha-256', listen: '127.0.0.1,0.0.0.0' });
    expect((await attempt(bootstrap(cluster.credentials))).message).toContain(
      'loopback or Unix sockets',
    );
    const hostile: Credentials = {
      ...cluster.credentials,
      admin: {
        ...cluster.credentials.admin,
        host: `${cluster.credentials.admin.host},db.example.com`,
      },
    };
    await expect(Effect.runPromise(bootstrap(hostile))).rejects.toThrow();
    expect(cluster.admin(`SELECT count(*) FROM pg_roles WHERE rolname LIKE 'fk_%'`).trim()).toBe(
      '0',
    );
  },
  120_000,
);
