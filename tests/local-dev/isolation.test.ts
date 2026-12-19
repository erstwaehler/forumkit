import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { LocalJobQueue, localObjects } from '../../scripts/local-dev/adapters';
import { bootstrapSql, managedClusterGuardSql } from '../../scripts/local-dev/database';
import {
  appHost,
  baseEnvironment,
  type Credentials,
  databaseName,
  identifier,
  instanceId,
  localHost,
  localPort,
  ownedSession,
  secret,
} from '../../scripts/local-dev/model';
import { readBirth, verifiedProcess } from '../../scripts/local-dev/runtime';

const temporary = await mkdtemp('/tmp/forumkit-isolation-');
afterAll(() => rm(temporary, { recursive: true, force: true }));
test('canonical worktree paths isolate names while symlinks retain identity', async () => {
  await mkdir(join(temporary, 'a'));
  await mkdir(join(temporary, 'b'));
  await symlink(join(temporary, 'a'), join(temporary, 'alias'));
  expect(instanceId(join(temporary, 'a'))).toBe(instanceId(join(temporary, 'alias')));
  expect(instanceId(join(temporary, 'a'))).not.toBe(instanceId(join(temporary, 'b')));
});
test('reject remote admin hosts and SQL injection before any connection', () => {
  for (const host of [
    'db.example.com',
    'localhost',
    '127.0.0.1.evil',
    '0.0.0.0',
    'https://127.0.0.1',
    // libpq host lists, remote fallbacks and ambiguous forms
    '/tmp/a,db.example.com',
    '/tmp/a,/tmp/b',
    '127.0.0.1,db.example.com',
    '::1,db.example.com',
    '/tmp/a?host=db.example.com',
    '/tmp/a#fragment',
    '/tmp/a%2Fb',
    "/tmp/it's",
    '/tmp/with space',
    '/tmp/../etc',
    '/tmp//double',
    '/tmp/trailing/',
    '/',
    '',
    'relative/socket',
    '@abstract',
    '[::1]',
    '127.0.0.2',
    `/${'a'.repeat(100)}`,
  ])
    expect(() => localHost(host), host).toThrow();
  expect(localHost('/tmp/owner-only/socket')).toBe('/tmp/owner-only/socket');
  expect(localHost('127.0.0.1')).toBe('127.0.0.1');
  expect(localHost('::1')).toBe('::1');
  expect(appHost('::1')).toBe('::1');
  expect(() => appHost('/tmp/socket')).toThrow();
  expect(() => appHost('localhost')).toThrow();
  for (const port of ['0', '65536', '01', '5432;', '', 'x'])
    expect(() => localPort(port), port).toThrow();
  expect(localPort('55432')).toBe('55432');
  for (const name of ['main', 'fk_x_core', 'fk_abc;DROP DATABASE postgres'])
    expect(() => identifier(name)).toThrow();
});
test('child environment excludes inherited production, AWS, SMTP and telemetry settings', () => {
  const old = { ...Bun.env };
  try {
    for (const key of [
      'AWS_ACCESS_KEY_ID',
      'AWS_PROFILE',
      'CORE_DATABASE_URL',
      'IDENTITY_DATABASE_URL',
      'EMAIL_SINK_HOST',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'NODE_OPTIONS',
      'BUN_OPTIONS',
      'PGSERVICE',
    ])
      Bun.env[key] = 'must-not-inherit';
    const env = baseEnvironment();
    expect(Object.values(env)).not.toContain('must-not-inherit');
    expect(env['AWS_EC2_METADATA_DISABLED']).toBe('true');
  } finally {
    for (const key of Object.keys(Bun.env)) if (!(key in old)) delete Bun.env[key];
    Object.assign(Bun.env, old);
  }
});
test('database bootstrap grants only service-specific runtime rights', () => {
  const c: Credentials = {
    version: 2,
    root: temporary,
    id: instanceId(temporary),
    admin: { host: '127.0.0.1', port: '55432', user: 'local', database: 'postgres' },
    app: { host: '127.0.0.1' },
    authSecret: secret(),
    passwords: {
      core_app: secret(),
      core_migrator: secret(),
      identity_app: secret(),
      identity_migrator: secret(),
    },
  };
  const sql = bootstrapSql(c, 'core');
  expect(sql).toContain(`REVOKE ALL ON DATABASE ${databaseName(c, 'core')} FROM PUBLIC`);
  expect(sql).not.toContain(c.passwords.identity_app);
  // No role password is ever sent to PostgreSQL; only SCRAM verifiers are.
  for (const password of Object.values(c.passwords)) expect(sql).not.toContain(password);
  expect(sql).not.toMatch(/PASSWORD '(?!SCRAM-SHA-256\$4096:)/);
  expect(sql).toContain("PASSWORD 'SCRAM-SHA-256$4096:");
  expect(sql).not.toContain('SUPERUSER CREATEDB');
  c.passwords.core_app = "'; SELECT pg_sleep(99);";
  expect(() => bootstrapSql(c, 'core')).toThrow();
});
test('cleanup guard pins destructive SQL to the runner cluster without requiring startup policy', () => {
  const c: Credentials = {
    version: 2,
    root: temporary,
    id: instanceId(temporary),
    admin: { host: '127.0.0.1', port: '55432', user: 'local', database: 'postgres' },
    app: { host: '127.0.0.1' },
    authSecret: secret(),
    passwords: {
      core_app: secret(),
      core_migrator: secret(),
      identity_app: secret(),
      identity_migrator: secret(),
    },
  };
  const previous = Bun.env['XDG_STATE_HOME'];
  Bun.env['XDG_STATE_HOME'] = temporary;
  try {
    const guard = managedClusterGuardSql(c);
    expect(guard).toContain(
      `current_setting('data_directory') <> '${join(temporary, 'forumkit/postgres/data')}'`,
    );
    expect(guard).toContain(`current_setting('port') <> '55432'`);
    expect(guard).toContain('rolsuper');
    expect(guard).not.toContain('pg_hba_file_rules');
    expect(guard).not.toContain('listen_addresses');
    expect(guard).not.toContain('password_encryption');
  } finally {
    if (previous === undefined) delete Bun.env['XDG_STATE_HOME'];
    else Bun.env['XDG_STATE_HOME'] = previous;
  }
});
test('session ownership requires exact canonical root, scoped name and loopback endpoints', () => {
  const id = instanceId(temporary);
  const s = {
    id: 'a'.repeat(16),
    name: `forumkit-${id}-stack`,
    cwd: temporary,
    urls: [{ port: 41000, local: 'http://127.0.0.1:41000' }],
  };
  expect(ownedSession(s, temporary, id)).toBe(true);
  expect(ownedSession({ ...s, cwd: '/unrelated' }, temporary, id)).toBe(false);
  expect(
    ownedSession(
      { ...s, urls: [{ ...s.urls[0], tailscale: 'https://private.example' }] },
      temporary,
      id,
    ),
  ).toBe(false);
});
test('bounded volatile queue accepts opaque references only and objects reject traversal/overwrite', async () => {
  const queue = new LocalJobQueue(1);
  const job = { jobRef: 'a'.repeat(32), inputObjectRef: 'b'.repeat(32) };
  await Effect.runPromise(queue.submit(job));
  await expect(Effect.runPromise(queue.submit(job))).rejects.toThrow();
  expect(await Effect.runPromise(queue.take())).toEqual(job);
  expect(await Effect.runPromise(new LocalJobQueue().take())).toBeUndefined();
  await expect(
    Effect.runPromise(queue.submit({ ...job, email: 'synthetic.invalid' } as typeof job)),
  ).rejects.toThrow();
  const objects = localObjects(temporary);
  await Effect.runPromise(objects.put(job.inputObjectRef, new Uint8Array([42])));
  expect((await Effect.runPromise(objects.get(job.inputObjectRef)))[0]).toBe(42);
  await expect(
    Effect.runPromise(objects.put(job.inputObjectRef, new Uint8Array([1]))),
  ).rejects.toThrow();
  await expect(Effect.runPromise(objects.get('../escape'))).rejects.toThrow();
});
test('process cleanup refuses recycled PID and unrelated process even when PID is live', async () => {
  const root = await realpath(process.cwd());
  const stat = await Effect.runPromise(readBirth(process.pid));
  const record = {
    pid: process.pid,
    birth: stat.birth ?? '',
    group: stat.group,
    token: secret(),
    root,
  };
  expect(await Effect.runPromise(verifiedProcess(record))).toBe(false);
  expect(await Effect.runPromise(verifiedProcess({ ...record, birth: '0' }))).toBe(false);
  expect(await Effect.runPromise(verifiedProcess({ ...record, pid: 2147483647 }))).toBe(false);
});
