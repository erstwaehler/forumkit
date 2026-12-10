// Destructive to the CURRENT synthetic development session, but not its data.
// The second worktree must remain running throughout. Explicit opt-in is required.
import assert from 'node:assert/strict';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { type Session, stateDirectory } from '../../scripts/local-dev/model';
import { command, task } from '../../scripts/local-dev/runtime';

const [otherArgument, confirmation] = Bun.argv.slice(2);
if (!otherArgument || confirmation !== '--synthetic-local-only')
  throw new Error('Usage: bun tests/local-dev/lifecycle.ts <other-root> --synthetic-local-only');
const root = process.cwd();
const other = resolve(otherArgument);
if (other === root) throw new Error('Distinct worktrees required');
const state = stateDirectory(root);
const status = (cwd: string) =>
  command(['scripts/local-dev/run', 'status'], { cwd }).pipe(
    Effect.map((value) => JSON.parse(value) as { state: string; sessions: Session[] }),
  );
const run = (action: string, ...args: string[]) =>
  command(['scripts/local-dev/run', action, ...args], { timeout: 1_800_000 });
const wait = <A>(probe: () => Promise<A>, accept: (a: A) => boolean, label: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 120; i++) {
      const result = yield* task(probe).pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (result !== undefined && accept(result)) return result;
      yield* Effect.sleep(500);
    }
    return yield* Effect.fail(new Error(`Timed out: ${label}`));
  });
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const peer = (yield* status(other)).sessions[0];
      assert.ok(peer);
      const peerWeb = peer.urls.find((u) => u.name === 'web');
      assert.ok(peerWeb);
      const peerAlive = () =>
        task(async () => {
          assert.equal(
            (await fetch(peerWeb.local, { signal: AbortSignal.timeout(10_000) })).status,
            200,
          );
          assert.equal((await Effect.runPromise(status(other))).sessions[0]?.id, peer.id);
        });
      yield* run('down');
      yield* peerAlive();
      yield* run('setup');
      yield* run('setup');
      yield* peerAlive();
      yield* run('dev');
      const session = (yield* status(root)).sessions[0];
      assert.ok(session);
      const web = session.urls.find((u) => u.name === 'web');
      assert.ok(web);
      const viteClient = yield* task(async () => (await fetch(`${web.local}/@vite/client`)).text());
      const token = /const wsToken = "([^"]+)"/.exec(viteClient)?.[1];
      assert.ok(token);
      const route = join(root, 'apps/web/src/routes/index.tsx');
      const source = yield* task(() => readFile(route, 'utf8'));
      yield* task(async () => {
        const response = await fetch(`${web.local}/src/routes/index.tsx`);
        assert.equal(response.status, 200);
        await response.text();
      });
      const messages: string[] = [];
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const ws = new WebSocket(
            `${web.local.replace('http:', 'ws:')}/?token=${token}`,
            'vite-hmr',
          );
          ws.onmessage = (event) => messages.push(String(event.data));
          return ws;
        }),
        (ws) => Effect.sync(() => ws.close()),
      );
      yield* wait(
        async () => socket.readyState,
        (s) => s === WebSocket.OPEN,
        'Vite HMR socket',
      );
      yield* Effect.acquireRelease(
        task(() => writeFile(route, `${source}\n// Synthetic native HMR acceptance probe.\n`)),
        () => task(() => writeFile(route, source)).pipe(Effect.orDie),
      );
      yield* wait(
        async () => messages,
        (m) => m.some((v) => v.includes('update') || v.includes('full-reload')),
        'Vite HMR notification',
      );
      const binary = join(state, 'target/debug/forumkit-core');
      const previous = (yield* task(() => stat(binary))).mtimeMs;
      const coreSource = join(root, 'services/core/src/lib.rs');
      const rust = yield* task(() => readFile(coreSource, 'utf8'));
      yield* Effect.acquireRelease(
        task(() =>
          writeFile(coreSource, `${rust}\n// Synthetic native rebuild acceptance probe.\n`),
        ),
        () => task(() => writeFile(coreSource, rust)).pipe(Effect.orDie),
      );
      yield* wait(
        () => stat(binary),
        (value) => value.mtimeMs > previous,
        'cargo-watch rebuild',
      );
      const health = session.urls.find((u) => u.name === 'core');
      assert.ok(health);
      yield* wait(
        async () => (await fetch(`${health.local}/readyz`)).status,
        (code) => code === 200,
        'Core restart readiness',
      );
      yield* peerAlive();
      // Simulate supervisor SIGKILL, leaving stale session/lease files and child process records.
      const procEntries = yield* task(() => readdir('/proc'));
      let worker: number | undefined;
      for (const entry of procEntries.filter((p) => /^\d+$/.test(p))) {
        const cmd = yield* task(() => readFile(`/proc/${entry}/cmdline`, 'utf8')).pipe(
          Effect.catch(() => Effect.succeed('')),
        );
        const argv = cmd.split('\0');
        if (argv.includes('__session') && argv.includes(session.id)) worker = Number(entry);
      }
      assert.ok(worker, 'owned Prex worker located by exact session ID');
      yield* Effect.sync(() => process.kill(worker, 'SIGKILL'));
      yield* wait(
        async () => (await Effect.runPromise(status(root))).state,
        (value) => value === 'stale',
        'stale session status',
      );
      yield* run('down');
      yield* peerAlive();
      yield* run('dev');
      yield* peerAlive();
      assert.equal((yield* status(root)).state, 'running');
      console.info(
        JSON.stringify({
          result: 'passed',
          migrationsRepeated: 2,
          hmrNotification: true,
          rustRebuild: true,
          crashedSupervisorRecovered: true,
          peerUnaffected: true,
        }),
      );
    }),
  ),
);
