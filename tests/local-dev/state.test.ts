import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import {
  assertOutsideWorktrees,
  type Credentials,
  cacheDirectory,
  credentialsFile,
  legacyStateDirectory,
  localHost,
  registryDirectory,
  setupFile,
  stateDirectory,
  targetFor,
  xdgStateHome,
} from '../../scripts/local-dev/model';
import { directory, json, save } from '../../scripts/local-dev/runtime';
import {
  beginSetup,
  completeSetup,
  ensureCacheTree,
  markSetup,
  migrateLegacyState,
  parseWorktreePaths,
  readSetup,
  requireSetup,
} from '../../scripts/local-dev/state';

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const scratch = await realpath(await mkdtemp('/tmp/forumkit-state-'));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const saved = {
  state: Bun.env['XDG_STATE_HOME'],
  cache: Bun.env['XDG_CACHE_HOME'],
  home: Bun.env['HOME'],
};
const restore = (key: 'XDG_STATE_HOME' | 'XDG_CACHE_HOME' | 'HOME', value: string | undefined) => {
  if (value === undefined) delete Bun.env[key];
  else Bun.env[key] = value;
};
let case_ = 0;
let xdg = '';
let worktree = '';
beforeEach(async () => {
  case_++;
  xdg = join(scratch, `case-${case_}/state`);
  worktree = join(scratch, `case-${case_}/worktree`);
  await mkdir(xdg, { recursive: true });
  await mkdir(worktree, { recursive: true });
  Bun.env['XDG_STATE_HOME'] = xdg;
  Bun.env['XDG_CACHE_HOME'] = join(scratch, `case-${case_}/cache`);
});
afterEach(() => {
  restore('XDG_STATE_HOME', saved.state);
  restore('XDG_CACHE_HOME', saved.cache);
  restore('HOME', saved.home);
});

test('an empty XDG_STATE_HOME is unset and a relative one is rejected', () => {
  Bun.env['HOME'] = scratch;
  Bun.env['XDG_STATE_HOME'] = '';
  expect(xdgStateHome()).toBe(join(scratch, '.local/state'));
  delete Bun.env['XDG_STATE_HOME'];
  expect(xdgStateHome()).toBe(join(scratch, '.local/state'));
  expect(registryDirectory()).toBe(join(scratch, '.local/state/forumkit/registry'));
  Bun.env['XDG_STATE_HOME'] = 'relative/state';
  expect(() => xdgStateHome()).toThrow();
  Bun.env['XDG_STATE_HOME'] = xdg;
  expect(xdgStateHome()).toBe(xdg);
  Bun.env['HOME'] = 'relative-home';
  Bun.env['XDG_STATE_HOME'] = '';
  expect(() => xdgStateHome()).toThrow();
});

test('host helper and runner reject the same resolved socket path before initdb', async () => {
  const target = join(scratch, `case-${case_}/state with space`);
  const alias = join(scratch, `case-${case_}/state-alias`);
  await mkdir(target, { recursive: true });
  await symlink(target, alias);
  Bun.env['XDG_STATE_HOME'] = `${alias}/`;
  expect(xdgStateHome()).toBe(await realpath(target));
  expect(() => localHost(join(xdgStateHome(), 'forumkit/postgres/socket'))).toThrow();
  const helper = Bun.spawnSync(
    [join(import.meta.dir, '../../scripts/local-dev/host-postgres.sh'), 'init'],
    {
      cwd: join(import.meta.dir, '../..'),
      env: { ...Bun.env, XDG_STATE_HOME: `${alias}/` },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  expect(helper.exitCode).toBe(2);
  expect(helper.stderr.toString()).toContain('Unsupported PostgreSQL socket path');
  expect(await Bun.file(join(target, 'forumkit/postgres/data')).exists()).toBe(false);
});

test('host helper preserves a trailing newline while validating the resolved state path', async () => {
  const target = join(scratch, `case-${case_}/state\n`);
  await mkdir(target, { recursive: true });
  Bun.env['XDG_STATE_HOME'] = target;
  const helper = Bun.spawnSync(
    [join(import.meta.dir, '../../scripts/local-dev/host-postgres.sh'), 'init'],
    {
      cwd: join(import.meta.dir, '../..'),
      env: { ...Bun.env, XDG_STATE_HOME: target },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  expect(helper.exitCode).toBe(2);
  expect(helper.stderr.toString()).toContain('Unsupported PostgreSQL socket path');
  expect(await Bun.file(join(target, 'forumkit/postgres/data')).exists()).toBe(false);
});

test('state lives under XDG state, never in the worktree, and per-worktree keys differ', async () => {
  const other = join(scratch, `case-${case_}/other`);
  await mkdir(other);
  const t = targetFor(worktree);
  expect(t.state.startsWith(`${xdg}/forumkit/instances/`)).toBe(true);
  expect(t.state.startsWith(worktree)).toBe(false);
  expect(credentialsFile(t).startsWith(worktree)).toBe(false);
  expect(targetFor(other).state).not.toBe(t.state);
  expect(cacheDirectory(worktree).startsWith(worktree)).toBe(false);
  expect(stateDirectory(worktree)).toBe(t.state);
});

test('state inside, or containing, any worktree is rejected', () => {
  const roots = ['/work/a', '/work/b'];
  expect(() => assertOutsideWorktrees('/work/a/.local-dev/x', roots)).toThrow();
  expect(() => assertOutsideWorktrees('/work/b', roots)).toThrow();
  expect(() => assertOutsideWorktrees('/work', roots)).toThrow();
  expect(() => assertOutsideWorktrees('/home/user/.local/state/forumkit', roots)).not.toThrow();
  expect(() => assertOutsideWorktrees('/work/ab', roots)).not.toThrow();
});

test('worktree path parsing preserves embedded newlines from NUL-delimited Git output', () => {
  expect(
    parseWorktreePaths('worktree /tmp/ordinary\0HEAD abc\0\0worktree /tmp/with\nnewline\0'),
  ).toEqual(['/tmp/ordinary', '/tmp/with\nnewline']);
});

test('cache symlink ancestors cannot create state inside another checkout', async () => {
  const peer = join(scratch, `case-${case_}/peer`);
  const cacheHome = join(scratch, `case-${case_}/outside-cache`);
  await mkdir(peer);
  await mkdir(cacheHome);
  await symlink(peer, join(cacheHome, 'forumkit'));
  Bun.env['XDG_CACHE_HOME'] = cacheHome;
  await expect(run(ensureCacheTree(worktree, [worktree, peer]))).rejects.toThrow();
  expect(await Bun.file(join(peer, 'instances')).exists()).toBe(false);
});

test('private directories reject symlinks and tighten permissions', async () => {
  const real = join(scratch, `case-${case_}/real`);
  await mkdir(real, { mode: 0o755 });
  await chmod(real, 0o755);
  await run(directory(real));
  expect((await lstat(real)).mode & 0o777).toBe(0o700);
  const link = join(scratch, `case-${case_}/link`);
  await symlink(real, link);
  await expect(run(directory(link))).rejects.toThrow();
  expect((await lstat(real)).mode & 0o777).toBe(0o700);
});

test('state files are written atomically with mode 0600 and read only when private', async () => {
  const path = join(scratch, `case-${case_}/value.json`);
  await run(save(path, { value: 1 }));
  expect((await lstat(path)).mode & 0o777).toBe(0o600);
  expect(await run(json<{ value: number }>(path))).toEqual({ value: 1 });
  await run(save(path, { value: 2 }));
  expect(await run(json<{ value: number }>(path))).toEqual({ value: 2 });
  expect((await readdir(join(scratch, `case-${case_}`))).filter((f) => f.endsWith('.tmp'))).toEqual(
    [],
  );
  await chmod(path, 0o644);
  await expect(run(json(path))).rejects.toThrow();
  await chmod(path, 0o600);
  const link = join(scratch, `case-${case_}/link.json`);
  await symlink(path, link);
  await expect(run(json(link))).rejects.toThrow();
  // A planted symlink at the destination is replaced, never followed.
  const target = join(scratch, `case-${case_}/victim.json`);
  await writeFile(target, 'keep', { mode: 0o600 });
  const planted = join(scratch, `case-${case_}/planted.json`);
  await symlink(target, planted);
  await run(save(planted, { value: 3 }));
  expect(await Bun.file(target).text()).toBe('keep');
  // Parse errors never echo file content.
  const invalid = join(scratch, `case-${case_}/invalid.json`);
  await writeFile(invalid, 'synthetic-canary-value', { mode: 0o600 });
  await expect(run(json(invalid))).rejects.toThrow(/not valid JSON/);
  await expect(run(json(invalid))).rejects.not.toThrow(/synthetic-canary-value/);
});

test('setup is separate from credentials and only a completed marker allows start', async () => {
  const t = targetFor(worktree);
  await run(directory(t.state));
  expect(await run(readSetup(t))).toBeUndefined();
  await expect(run(requireSetup(t))).rejects.toThrow(/incomplete/);
  await run(markSetup(t, 'incomplete'));
  await expect(run(requireSetup(t))).rejects.toThrow(/incomplete/);
  await run(markSetup(t, 'complete'));
  await run(requireSetup(t));
  expect(setupFile(t)).not.toBe(credentialsFile(t));
  // A marker that names another worktree is not accepted.
  await run(
    save(setupFile(t), {
      version: 1,
      root: '/elsewhere',
      id: t.id,
      phase: 'complete',
      updatedAt: '',
    }),
  );
  await expect(run(requireSetup(t))).rejects.toThrow();
});

test('setup replacement preserves old credentials when invalidation fails and registry failure stays incomplete', async () => {
  const t = targetFor(worktree);
  await run(directory(t.state));
  const old = {
    version: 2 as const,
    root: worktree,
    id: t.id,
    admin: { host: '/tmp/owner-only/socket', port: '55432', user: 'local', database: 'postgres' },
    app: { host: '127.0.0.1' as const },
    passwords: {
      core_app: 'a'.repeat(64),
      core_migrator: 'b'.repeat(64),
      identity_app: 'c'.repeat(64),
      identity_migrator: 'd'.repeat(64),
    },
    authSecret: 'e'.repeat(64),
  };
  await run(save(credentialsFile(t), old));
  await mkdir(setupFile(t));
  await expect(run(beginSetup(t, { ...old, authSecret: 'f'.repeat(64) }))).rejects.toThrow();
  expect(await run(json<Credentials>(credentialsFile(t)))).toEqual(old);
  await expect(run(requireSetup(t))).rejects.toThrow();

  await rm(setupFile(t), { recursive: true, force: true });
  await run(markSetup(t, 'incomplete'));
  const registry = join(scratch, `case-${case_}/registry-entry`);
  await mkdir(registry);
  await expect(run(completeSetup(t, registry, { version: 1 }))).rejects.toThrow();
  await expect(run(requireSetup(t))).rejects.toThrow(/incomplete/);
});

const legacyCredentials = (root: string, id: string) => ({
  version: 1,
  root,
  id,
  admin: { host: '/tmp/owner-only/socket', port: '55432', user: 'local', database: 'postgres' },
  passwords: {
    core_app: 'a'.repeat(64),
    core_migrator: 'b'.repeat(64),
    identity_app: 'c'.repeat(64),
    identity_migrator: 'd'.repeat(64),
  },
  authSecret: 'e'.repeat(64),
});
const plantLegacy = async (value: unknown) => {
  const t = targetFor(worktree);
  const legacy = legacyStateDirectory(worktree);
  await mkdir(join(legacy, 'processes'), { recursive: true, mode: 0o700 });
  await writeFile(join(legacy, 'credentials.json'), JSON.stringify(value), { mode: 0o600 });
  await writeFile(join(legacy, 'instance.json'), '{}', { mode: 0o600 });
  await writeFile(join(legacy, 'processes', 'core.json'), '{}', { mode: 0o600 });
  await run(directory(t.state));
  return { t, legacy };
};

test('legacy in-worktree credentials migrate to private state and are removed from the worktree', async () => {
  const t = targetFor(worktree);
  const { legacy } = await plantLegacy(legacyCredentials(worktree, t.id));
  expect(await run(migrateLegacyState(t))).toBe('migrated');
  const moved = await run(json<Credentials>(credentialsFile(t)));
  expect(moved.version).toBe(2);
  expect(moved.app.host).toBe('127.0.0.1');
  expect(moved.passwords.core_app).toBe('a'.repeat(64));
  expect((await readdir(legacy)).sort()).toEqual([]);
  // Setup stays incomplete until it is run again.
  await expect(run(requireSetup(t))).rejects.toThrow();
  expect(await run(migrateLegacyState(t))).toBe('none');
});

test('superseded legacy credentials are removed without overwriting current state', async () => {
  const t = targetFor(worktree);
  const { legacy } = await plantLegacy(legacyCredentials(worktree, t.id));
  await run(save(credentialsFile(t), { version: 2, marker: 'current' }));
  expect(await run(migrateLegacyState(t))).toBe('superseded');
  expect(await run(json<{ version: number; marker: string }>(credentialsFile(t)))).toEqual({
    version: 2,
    marker: 'current',
  });
  expect(await readdir(legacy)).toEqual([]);
});

test('legacy credentials that are not exact, private and matching are rejected', async () => {
  const t = targetFor(worktree);
  for (const mutate of [
    (c: ReturnType<typeof legacyCredentials>) => ({ ...c, root: '/elsewhere' }),
    (c: ReturnType<typeof legacyCredentials>) => ({ ...c, id: 'f'.repeat(24) }),
    (c: ReturnType<typeof legacyCredentials>) => ({ ...c, version: 3 }),
    (c: ReturnType<typeof legacyCredentials>) => ({
      ...c,
      admin: { ...c.admin, host: '/tmp/a,db.example.com' },
    }),
  ]) {
    const { legacy } = await plantLegacy(mutate(legacyCredentials(worktree, t.id)));
    await expect(run(migrateLegacyState(t))).rejects.toThrow(/rejected/);
    expect(await Bun.file(credentialsFile(t)).exists()).toBe(false);
    await rm(legacy, { recursive: true, force: true });
  }
  // Group-readable and symlinked files are rejected before any content is used.
  const { legacy } = await plantLegacy(legacyCredentials(worktree, t.id));
  await chmod(join(legacy, 'credentials.json'), 0o640);
  await expect(run(migrateLegacyState(t))).rejects.toThrow(/rejected/);
  await rm(legacy, { recursive: true, force: true });
  await mkdir(legacy, { recursive: true });
  await writeFile(
    join(scratch, 'outside.json'),
    JSON.stringify(legacyCredentials(worktree, t.id)),
    { mode: 0o600 },
  );
  await symlink(join(scratch, 'outside.json'), join(legacy, 'credentials.json'));
  await expect(run(migrateLegacyState(t))).rejects.toThrow(/rejected/);
  expect(await Bun.file(credentialsFile(t)).exists()).toBe(false);
});

test('legacy cleanup failure keeps the credential trigger for a safe retry', async () => {
  const t = targetFor(worktree);
  const { legacy } = await plantLegacy(legacyCredentials(worktree, t.id));
  await rm(join(legacy, 'instance.json'));
  await mkdir(join(legacy, 'instance.json'));
  await expect(run(migrateLegacyState(t))).rejects.toThrow();
  expect(await Bun.file(join(legacy, 'credentials.json')).exists()).toBe(true);
  expect(await run(json<Credentials>(credentialsFile(t)))).toMatchObject({ version: 2 });
  await rm(join(legacy, 'instance.json'), { recursive: true });
  expect(await run(migrateLegacyState(t))).toBe('superseded');
  expect(await readdir(legacy)).toEqual([]);
});
