import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { localObjects } from '../../scripts/local-dev/adapters';

const scratch = await mkdtemp('/tmp/forumkit-objects-');
afterAll(() => rm(scratch, { recursive: true, force: true }));
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const key = (n: number) => n.toString(16).padStart(32, '0');
const settle = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.match(effect, { onSuccess: () => true as const, onFailure: () => false as const }),
  );

test('an existing object is never overwritten and nothing is left behind', async () => {
  const directory = join(scratch, 'existing');
  await mkdir(directory);
  const objects = localObjects(directory);
  await run(objects.put(key(1), new Uint8Array([1, 2, 3])));
  expect(await settle(objects.put(key(1), new Uint8Array([9])))).toBe(false);
  expect([...(await run(objects.get(key(1))))]).toEqual([1, 2, 3]);
  expect(await readdir(directory)).toEqual([key(1)]);
  // A file that already holds the key (not created by this adapter) is preserved too.
  await writeFile(join(directory, key(2)), 'pre-existing', { mode: 0o600 });
  expect(await settle(objects.put(key(2), new Uint8Array([7])))).toBe(false);
  expect(await Bun.file(join(directory, key(2))).text()).toBe('pre-existing');
  expect((await readdir(directory)).sort()).toEqual([key(1), key(2)]);
});

test('concurrent creations of one key admit exactly one winner with its complete content', async () => {
  const directory = join(scratch, 'concurrent');
  await mkdir(directory);
  const objects = localObjects(directory);
  const payloads = Array.from({ length: 24 }, (_, i) => new Uint8Array(4096).fill(i + 1));
  const results = await Promise.all(
    payloads.map((payload) => settle(objects.put(key(5), payload))),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = payloads[results.indexOf(true)];
  expect([...(await run(objects.get(key(5))))]).toEqual([...(winner ?? [])]);
  expect(await readdir(directory)).toEqual([key(5)]);
});

test('a write that fails midway removes only its own partial file and can be retried', async () => {
  const directory = join(scratch, 'partial');
  await mkdir(directory);
  await writeFile(join(directory, key(8)), 'neighbour', { mode: 0o600 });
  // Run the write in a child limited to 1024-byte files, so the 8 KiB write fails after creation.
  const child = Bun.spawnSync(
    [
      'sh',
      '-c',
      'ulimit -f 2 && exec "$0" --no-env-file "$1" "$2" "$3"',
      process.execPath,
      join(import.meta.dir, 'fixtures/limited-write.ts'),
      directory,
      key(9),
    ],
    { cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' },
  );
  expect(child.stdout.toString().trim()).toBe('{"largeSucceeded":false,"retrySucceeded":true}');
  expect((await readdir(directory)).sort()).toEqual([key(8), key(9)]);
  expect((await Bun.file(join(directory, key(9))).bytes()).length).toBe(64);
  expect(await Bun.file(join(directory, key(8))).text()).toBe('neighbour');
});

test('traversal and non-opaque keys are rejected', async () => {
  const directory = join(scratch, 'keys');
  await mkdir(directory);
  const objects = localObjects(directory);
  for (const bad of ['../escape', 'short', `${key(1)}.tmp`, `${key(1)}/x`, 'A'.repeat(32)]) {
    expect(await settle(objects.put(bad, new Uint8Array([1])))).toBe(false);
    expect(await settle(objects.get(bad))).toBe(false);
  }
  expect(await readdir(directory)).toEqual([]);
});
