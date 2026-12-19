import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { Effect } from 'effect';
import { baseEnvironment } from '../../scripts/local-dev/model';
import { command, execute, groupAlive } from '../../scripts/local-dev/runtime';

const scratch = await mkdtemp('/tmp/forumkit-runtime-');
afterAll(() => rm(scratch, { recursive: true, force: true }));
const env = { ...baseEnvironment() };

// Finds live processes whose command line contains a unique marker, excluding zombies.
const withMarker = async (marker: string) => {
  const found: number[] = [];
  for (const entry of (await readdir('/proc')).filter((e) => /^\d+$/.test(e))) {
    const cmdline = await readFile(`/proc/${entry}/cmdline`, 'utf8').catch(() => '');
    if (!cmdline.includes(marker) || Number(entry) === process.pid) continue;
    const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(() => '');
    if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') continue;
    found.push(Number(entry));
  }
  return found;
};
// A unique, valid sleep duration doubles as a process marker visible in /proc/<pid>/cmdline.
const unique = (base = 600) =>
  `${base}.${Math.floor(Math.random() * 1e9)
    .toString()
    .padStart(9, '0')}`;

test('a child that ignores SIGTERM is killed, reaped, and its whole group is gone before timeout returns', async () => {
  const marker = unique();
  const script = `trap '' TERM; (trap '' TERM; exec sleep ${marker}1) & exec sleep ${marker}2`;
  const started = Date.now();
  const failure = await Effect.runPromise(
    Effect.flip(
      command(['sh', '-c', script], {
        env,
        quiet: true,
        timeout: 400,
        grace: { graceMs: 300, killMs: 3_000 },
      }),
    ),
  );
  expect(failure.message).toContain('timed out');
  // Bounded: timeout + grace + kill, never an unbounded wait.
  expect(Date.now() - started).toBeLessThan(6_000);
  // Control returned only after cleanup was confirmed.
  expect(await withMarker(marker)).toEqual([]);
});

test('a child that exits on SIGTERM is not escalated and descendants do not survive', async () => {
  const marker = unique();
  const failure = await Effect.runPromise(
    Effect.flip(
      command(['sh', '-c', `sleep ${marker}1 & sleep ${marker}2 & wait`], {
        env,
        quiet: true,
        timeout: 300,
      }),
    ),
  );
  expect(failure.message).toContain('timed out');
  expect(await withMarker(marker)).toEqual([]);
});

test('timeout racing with a natural exit never leaves a process behind or a false failure type', async () => {
  const marker = unique();
  for (let attempt = 0; attempt < 12; attempt++) {
    const result = await Effect.runPromise(
      Effect.exit(
        execute(['sh', '-c', `sleep 0.${150 + attempt * 5}; : ${marker}-${attempt}`], {
          env,
          quiet: true,
          timeout: 200,
        }),
      ),
    );
    // Either outcome is valid; both must finish with nothing running.
    if (result._tag === 'Success') expect(result.value.code).toBe(0);
    else expect(String(result.cause)).toContain('timed out');
  }
  expect(await withMarker(marker)).toEqual([]);
});

test('an interrupted command stops its group and a normal exit does not touch a worker it started', async () => {
  const interrupted = unique(601);
  const controller = new AbortController();
  const pending = Effect.runPromise(
    command(['sh', '-c', `trap '' TERM; sleep ${interrupted}`], {
      env,
      quiet: true,
      timeout: 60_000,
      grace: { graceMs: 200 },
    }),
    { signal: controller.signal },
  ).catch(() => 'stopped');
  while ((await withMarker(interrupted)).length === 0) await Bun.sleep(25);
  controller.abort();
  expect(await pending).toBe('stopped');
  expect(await withMarker(interrupted)).toEqual([]);

  // A successful command may deliberately leave a worker (as `prex start` does). It is not killed.
  const worker = unique(602);
  expect(
    await Effect.runPromise(
      command(['sh', '-c', `sleep ${worker} >/dev/null 2>&1 & echo started`], {
        env,
        quiet: true,
      }),
    ),
  ).toBe('started');
  const [pid] = await withMarker(worker);
  expect(pid).toBeDefined();
  expect(pid && groupAlive(pid)).toBe(false); // the worker is not a group leader
  for (const survivor of await withMarker(worker)) process.kill(survivor, 'SIGKILL');
});

test('nonzero exits report redacted diagnostics and never inherit the parent group', async () => {
  const failure = await Effect.runPromise(
    Effect.flip(
      command(['sh', '-c', 'echo "secret-value SCRAM-SHA-256$4096:AAAA$BBBB:CCCC" >&2; exit 3'], {
        env,
        quiet: true,
        redact: ['secret-value'],
      }),
    ),
  );
  expect(failure.message).toContain('failed (3)');
  expect(failure.message).not.toContain('secret-value');
  expect(failure.message).not.toContain('SCRAM-SHA-256$4096');
  const quiet = await Effect.runPromise(
    Effect.flip(command(['sh', '-c', 'echo leaked >&2; exit 1'], { env, quiet: true })),
  );
  expect(quiet.message).not.toContain('leaked');
});
