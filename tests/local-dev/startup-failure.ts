// Real-Prex failure injection for the startup metadata write. Run from a synthetic worktree
// that has completed setup and has no running session. While `prex start` is working, this
// replaces instance.json with a directory, so the controller's real atomic write after the
// session exists fails. The controller must stop exactly its own session and leave nothing running.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, readlink, rename, rm, stat } from 'node:fs/promises';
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

// Prex keeps a stopped session's directory and output log, which names this worktree's instance.
// That is durable evidence the failed invocation created a real session, even when recovery stops
// it before `prex list` can observe it.
const prexSessionRoot = join(
  Bun.env['XDG_STATE_HOME'] || join(Bun.env['HOME'] ?? '', '.local/state'),
  'prex/sessions',
);
const sessionDirectories = async () => new Set(await readdir(prexSessionRoot).catch(() => []));
const createdSessionFor = async (existing: Set<string>) => {
  for (const entry of await sessionDirectories()) {
    if (existing.has(entry)) continue;
    const log = await readFile(join(prexSessionRoot, entry, 'output.log'), 'utf8').catch(() => '');
    if (log.includes(`/instances/${id}/`)) return entry;
  }
  return undefined;
};

const before = await prexSessions();
assert.ok(!before.some((s) => s.name.startsWith(`forumkit-${id}-`)), 'stop this worktree first');
const peers = before.map((s) => s.id);
const existingDirectories = await sessionDirectories();
const previous = await Effect.runPromise(
  json<{ token: string; phase: string }>(metadataFile(target)),
).catch(() => undefined);
const metadata = metadataFile(target);
const captured = `${metadata}.startup-failure-test`;
await rm(captured, { force: true });
const child = run('dev', 'solver');
let injected = false;
let started = false;
let exitCode: number;
let stderr: string;
try {
  // Move the record aside atomically as soon as this invocation records `starting`, before
  // `prex start` returns, then install a directory so the post-session `running` write fails.
  // The moved copy shows which record was taken; if the controller had already committed
  // `running`, it is restored so `down` can still stop the session, and the run is inconclusive.
  const deadline = Date.now() + 30 * 60_000;
  while (!injected && child.exitCode === null && Date.now() < deadline) {
    const meta = await Effect.runPromise(json<{ phase: string; token: string }>(metadata)).catch(
      () => undefined,
    );
    if (meta?.phase === 'starting' && meta.token !== previous?.token) {
      await rename(metadata, captured);
      const taken = await Effect.runPromise(json<{ phase: string; token: string }>(captured));
      if (taken.phase !== 'starting' || taken.token !== meta.token) {
        await rename(captured, metadata);
        throw new Error('Inconclusive: the controller committed before injection; record restored');
      }
      await mkdir(metadata);
      await rm(captured, { force: true });
      injected = true;
    } else await Bun.sleep(5);
  }
  while (injected && !started && child.exitCode === null && Date.now() < deadline) {
    started = (await prexSessions()).some((session) => session.name.startsWith(`forumkit-${id}-`));
    if (!started) await Bun.sleep(5);
  }
  exitCode = await child.exited;
  stderr = await new Response(child.stderr).text();
  started ||= (await createdSessionFor(existingDirectories)) !== undefined;
} finally {
  // Remove only the test-owned directory; a file here is the controller's real record.
  if (injected && (await stat(metadata).catch(() => undefined))?.isDirectory())
    await rm(metadata, { recursive: true, force: true });
}
assert.ok(injected, 'startup metadata window was not observed');
assert.ok(started, 'the current invocation must start a real Prex session before failing');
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
