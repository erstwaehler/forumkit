import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { instanceId } from '../../scripts/local-dev/model';

// The controller under test is this checkout. Peers are lifecycle targets whose files must never run.
const controller = join(import.meta.dir, '../../scripts/local-dev/cli.ts');
const repository = join(import.meta.dir, '../..');

const scratch = await realpath(await mkdtemp('/tmp/forumkit-peer-'));
const xdg = join(scratch, 'state');
const cache = join(scratch, 'cache');
const bin = join(scratch, 'bin');
const prexLog = join(scratch, 'prex.log');
const prexList = join(scratch, 'prex-list.json');
const registry = join(xdg, 'forumkit/registry');
const holders: Bun.Subprocess[] = [];
// The holder is a detached group so killing it also releases the lock held by its sleep child.
const killGroup = (child: Bun.Subprocess) => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
};

beforeAll(async () => {
  await mkdir(bin);
  await mkdir(registry, { recursive: true, mode: 0o700 });
  await mkdir(join(xdg, 'forumkit/locks'), { recursive: true, mode: 0o700 });
  await mkdir(cache, { recursive: true, mode: 0o700 });
  // Stub of the installed Prex 0.1.0 command surface used by the controller.
  await writeFile(
    join(bin, 'prex'),
    `#!/usr/bin/env bash
case "$1" in
  --version) echo 0.1.0 ;;
  list) if [ -s "${prexList}" ]; then cat "${prexList}"; else echo '[]'; fi ;;
  stop) echo "stop $2" >> "${prexLog}"; echo '{}' ;;
  *) echo "unexpected prex invocation" >&2; exit 64 ;;
esac
`,
    { mode: 0o755 },
  );
  await chmod(join(bin, 'prex'), 0o755);
});
afterEach(async () => {
  for (const holder of holders.splice(0)) killGroup(holder);
  await rm(prexLog, { force: true });
  await rm(prexList, { force: true });
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

// A peer checkout whose current revision would run code if anything executed it.
const makePeer = async (name: string) => {
  const root = join(scratch, name);
  const canary = join(scratch, `${name}.canary`);
  const trap = `await Bun.write(${JSON.stringify(canary)}, 'executed');\n`;
  await mkdir(join(root, 'scripts/local-dev'), { recursive: true });
  await writeFile(join(root, 'scripts/local-dev/cli.ts'), trap);
  await writeFile(join(root, 'scripts/local-dev/service.ts'), trap);
  await writeFile(join(root, 'preload.ts'), trap);
  await writeFile(join(root, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  await writeFile(
    join(root, 'scripts/local-dev/run'),
    `#!/usr/bin/env bash\ntouch ${JSON.stringify(canary)}\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { postinstall: `touch ${canary}` } }),
  );
  const id = instanceId(root);
  const state = join(xdg, 'forumkit/instances', id);
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(join(registry, `${id}.json`), JSON.stringify({ version: 1, root, id }), {
    mode: 0o600,
  });
  return { root, id, state, canary, lock: join(xdg, 'forumkit/locks', `${id}.lock`) };
};
type Peer = Awaited<ReturnType<typeof makePeer>>;
const executed = (peer: Peer) => Bun.file(peer.canary).exists();

const controllerEnvironment = () => ({
  PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
  HOME: Bun.env['HOME'] ?? scratch,
  USER: Bun.env['USER'] ?? 'tester',
  XDG_STATE_HOME: xdg,
  XDG_CACHE_HOME: cache,
});
const invoke = (...args: string[]) => {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', controller, ...args], {
    cwd: repository,
    env: controllerEnvironment(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};
const summary = (out: string) =>
  (
    JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as {
      results: { id: string; result: string }[];
    }
  ).results;
const fakeSession = (peer: Peer) => ({
  id: 'a'.repeat(16),
  name: `forumkit-${peer.id}-stack`,
  cwd: peer.root,
  startedAt: new Date().toISOString(),
  log: '',
  urls: [41000, 41001, 41002, 41003].map((port) => ({ port, local: `http://127.0.0.1:${port}` })),
});

const registryFiles = async () =>
  (await Array.fromAsync(new Bun.Glob('*.json').scan(registry))).sort();
const reset = async () => {
  for (const file of await registryFiles()) await rm(join(registry, file));
};

test('list and down-all never execute a peer worktree, whatever revision it has checked out', async () => {
  await reset();
  const a = await makePeer('peer-a');
  const b = await makePeer('peer-b');
  const listed = invoke('list');
  expect(listed.code).toBe(0);
  const rows = listed.out
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { id: string; state: string });
  expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  expect(rows.every((r) => r.state === 'not-started')).toBe(true);
  const stopped = invoke('down-all');
  expect(stopped.code).toBe(0);
  expect(summary(stopped.out).sort((x, y) => x.id.localeCompare(y.id))).toEqual(
    [a.id, b.id].sort().map((id) => ({ id, result: 'stopped' })),
  );
  expect(await executed(a)).toBe(false);
  expect(await executed(b)).toBe(false);
}, 30_000);

test('down-all continues past a busy peer, preserves every lock and reports the skip', async () => {
  await reset();
  const busy = await makePeer('peer-busy');
  const idle = await makePeer('peer-idle');
  const holder = Bun.spawn(['flock', busy.lock, 'sleep', '30'], {
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  });
  holders.push(holder);
  while (!(await Bun.file(busy.lock).exists())) await Bun.sleep(20);
  await Bun.sleep(150);
  const outcome = invoke('down-all');
  const results = Object.fromEntries(summary(outcome.out).map((r) => [r.id, r.result]));
  expect(results[busy.id]).toBe('busy');
  expect(results[idle.id]).toBe('stopped');
  expect(outcome.code).toBe(73);
  expect(outcome.err).toContain(busy.id);
  // The busy peer's lock is still held by its owner and was neither stolen nor removed.
  expect(await Bun.file(busy.lock).exists()).toBe(true);
  expect(Bun.spawnSync(['flock', '--nonblock', busy.lock, 'true']).exitCode).toBe(1);
  expect(holder.exitCode).toBeNull();
  expect(await executed(busy)).toBe(false);
  expect(await executed(idle)).toBe(false);
  // A lock held by someone else never blocks the idle peer, and releasing it makes it stoppable.
  killGroup(holder);
  await holder.exited;
  const retry = invoke('down-all');
  expect(retry.code).toBe(0);
}, 30_000);

test('a session that merely looks like a peer session is a conflict and is never stopped', async () => {
  await reset();
  const impostor = await makePeer('peer-impostor');
  const owned = await makePeer('peer-owned');
  await writeFile(
    prexList,
    JSON.stringify([fakeSession(impostor), { ...fakeSession(owned), id: 'b'.repeat(16) }]),
  );
  // Only the second peer has an ownership record for its exact session.
  await writeFile(
    join(owned.state, 'instance.json'),
    JSON.stringify({
      version: 1,
      root: owned.root,
      id: owned.id,
      token: 't',
      profile: 'stack',
      startedAt: '',
      phase: 'running',
      session: { ...fakeSession(owned), id: 'b'.repeat(16) },
    }),
    { mode: 0o600 },
  );
  const outcome = invoke('down-all');
  const results = Object.fromEntries(summary(outcome.out).map((r) => [r.id, r.result]));
  expect(results[impostor.id]).toBe('conflict');
  expect(results[owned.id]).toBe('stopped');
  expect(outcome.code).toBe(1);
  const stops = (await readFile(prexLog, 'utf8')).trim().split('\n');
  expect(stops).toEqual([`stop ${'b'.repeat(16)}`]);
}, 30_000);

test('down-all fails closed when a worktree has multiple owned sessions', async () => {
  await reset();
  const peer = await makePeer('peer-multiple-sessions');
  const first = fakeSession(peer);
  const second = { ...fakeSession(peer), id: 'b'.repeat(16) };
  await writeFile(prexList, JSON.stringify([first, second]));
  await writeFile(
    join(peer.state, 'instance.json'),
    JSON.stringify({
      version: 1,
      root: peer.root,
      id: peer.id,
      token: 't',
      profile: 'stack',
      startedAt: '',
      phase: 'starting',
    }),
    { mode: 0o600 },
  );
  const outcome = invoke('down-all');
  expect(summary(outcome.out)).toEqual([{ id: peer.id, result: 'conflict' }]);
  expect(outcome.code).toBe(1);
  expect(outcome.err).toMatch(/Multiple ForumKit sessions/);
  expect(await Bun.file(prexLog).exists()).toBe(false);
}, 30_000);

test('untrusted registry entries are skipped before anything is operated on', async () => {
  await reset();
  const real = await makePeer('peer-real');
  const moved = join(scratch, 'peer-moved');
  const movedId = instanceId(
    await (async () => {
      await mkdir(moved);
      return moved;
    })(),
  );
  await writeFile(
    join(registry, `${movedId}.json`),
    JSON.stringify({ version: 1, root: moved, id: movedId }),
    { mode: 0o600 },
  );
  await rm(moved, { recursive: true });
  // Wrong id for the file name, relative root, symlinked root, wrong version, hostile shape.
  const target = join(scratch, 'peer-link-target');
  await mkdir(target);
  const link = join(scratch, 'peer-link');
  await symlink(target, link);
  const linkId = 'c'.repeat(24);
  await writeFile(
    join(registry, `${linkId}.json`),
    JSON.stringify({ version: 1, root: link, id: linkId }),
    { mode: 0o600 },
  );
  const wrongId = 'd'.repeat(24);
  await writeFile(
    join(registry, `${wrongId}.json`),
    JSON.stringify({ version: 1, root: real.root, id: real.id }),
    { mode: 0o600 },
  );
  const relative = 'e'.repeat(24);
  await writeFile(
    join(registry, `${relative}.json`),
    JSON.stringify({ version: 1, root: 'peer-real', id: relative }),
    { mode: 0o600 },
  );
  const version = 'f'.repeat(24);
  await writeFile(
    join(registry, `${version}.json`),
    JSON.stringify({ version: 9, root: real.root, id: version }),
    { mode: 0o600 },
  );
  const loose = '1'.repeat(24);
  await writeFile(
    join(registry, `${loose}.json`),
    JSON.stringify({ version: 1, root: real.root, id: real.id }),
    { mode: 0o644 },
  );
  const outcome = invoke('down-all');
  expect(outcome.code).toBe(0);
  expect(summary(outcome.out)).toEqual([{ id: real.id, result: 'stopped' }]);
  for (const id of [movedId, linkId, wrongId, relative, version, loose])
    expect(outcome.err).toContain(id);
  expect(await executed(real)).toBe(false);
}, 30_000);
