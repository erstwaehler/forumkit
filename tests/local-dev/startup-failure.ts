// Real-Prex failure injection for the startup metadata write. Run from a synthetic worktree
// that has completed setup and has no running session. While `prex start` is working, this
// replaces instance.json with a directory, so the controller's real atomic write after the
// session exists fails. The controller must stop exactly its own session and leave nothing running.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { instanceId, metadataFile, stateDirectory, targetFor } from '../../scripts/local-dev/model';
import { json } from '../../scripts/local-dev/runtime';

const root = process.cwd();
const target = targetFor(root);
const id = instanceId(root);
const run = (...args: string[]) =>
  Bun.spawn(['scripts/local-dev/run', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
const prexSessions = async () => {
  const process_ = Bun.spawn(['prex', 'list', '--json'], {
    cwd: '/',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  return JSON.parse(await new Response(process_.stdout).text()) as { id: string; name: string }[];
};
const livingFromState = async () => {
  const binaries = join(stateDirectory(root), 'target/debug');
  const found: number[] = [];
  for (const entry of (await readdir('/proc')).filter((e) => /^\d+$/.test(e))) {
    const cmd = await readFile(`/proc/${entry}/cmdline`, 'utf8').catch(() => '');
    const cwd = await readlink(`/proc/${entry}/cwd`).catch(() => undefined);
    if (
      cmd.includes(binaries) ||
      (cwd === root && cmd.includes('scripts/local-dev/graph.ts') && cmd.includes('solver'))
    )
      found.push(Number(entry));
  }
  return found;
};

const before = await prexSessions();
assert.ok(!before.some((s) => s.name.startsWith(`forumkit-${id}-`)), 'stop this worktree first');
const peers = before.map((s) => s.id);
const previous = await Effect.runPromise(
  json<{ token: string; phase: string }>(metadataFile(target)),
).catch(() => undefined);
const child = run('dev', 'solver');
const metadata = metadataFile(target);
let injected = false;
let started = false;
// Inject as soon as this invocation records `starting`, before `prex start` returns. Nothing reads
// instance.json during startup, so the controller's next write is the post-session `running`
// write, which must fail. Checking for the Prex session first raced that write.
const deadline = Date.now() + 30 * 60_000;
while (!injected && child.exitCode === null && Date.now() < deadline) {
  const meta = await Effect.runPromise(json<{ phase: string; token: string }>(metadata)).catch(
    () => undefined,
  );
  if (meta?.phase === 'starting' && meta.token !== previous?.token) {
    await rm(metadata, { force: true });
    await mkdir(metadata);
    injected = true;
    break;
  }
  await Bun.sleep(5);
}
// The failure must happen after a real session exists, so observe it before the controller stops it.
while (injected && !started && child.exitCode === null && Date.now() < deadline) {
  started = (await prexSessions()).some((session) => session.name.startsWith(`forumkit-${id}-`));
  if (!started) await Bun.sleep(5);
}
assert.ok(injected, 'startup metadata window was not observed');
assert.ok(started, 'the current invocation must start a real Prex session before injection');
const exitCode = await child.exited;
const stderr = await new Response(child.stderr).text();
await rm(metadata, { recursive: true, force: true });
assert.notEqual(exitCode, 0, 'startup must fail');
assert.ok(
  /EISDIR|EEXIST|ENOTEMPTY|directory|rename/i.test(stderr),
  'original write error is reported',
);
const after = await prexSessions();
assert.deepEqual(
  after.filter((s) => s.name.startsWith(`forumkit-${id}-`)),
  [],
  'the session created by the failed start must be stopped',
);
assert.deepEqual(after.map((s) => s.id).sort(), peers.sort(), 'no other Prex session was touched');
await Bun.sleep(500);
assert.deepEqual(await livingFromState(), [], 'no orphan process remains');
console.info(
  JSON.stringify({
    result: 'passed',
    startupFailedWith: 'metadata write',
    orphanSessions: 0,
    orphanProcesses: 0,
    otherSessionsUntouched: peers.length,
  }),
);
