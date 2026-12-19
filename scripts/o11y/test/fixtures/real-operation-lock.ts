/**
 * Runs FK-003A's REAL `operation-lock` command code (argument parsing, forumkit-lifecycle/v1 envelope, exit codes and
 * the lock rules in scripts/cloud/src/lock.ts) over a directory-backed object store, through A's test-only entry
 * `scripts/cloud/src/testing/file-store-cli.ts`. This replaces the earlier FK-003C stand-in, so FK-003C's adapter is
 * verified against A's implementation rather than against a description of it (FK-003D integration).
 *
 * Environment (set by the test wrapper script):
 *   FAKE_LOCK_STORE         object-store directory; the lock record is `<store>/locks/<env>.json`
 *   FAKE_LOCK_LOG           optional call log, one command name per line
 *   FAKE_LOCK_FENCE_REFUSE  `1`: run `fence` at the real clock, so A refuses because the prior heartbeat is within its
 *                           lease. Otherwise `fence` runs with the clock shifted past the lease and the 3,600 s maximum
 *                           credential lifetime, which is the only way to satisfy A's fence age rule in a unit test.
 *
 * The only command not implemented by A is the test-only `steal <env>`: it rewrites the record as if another
 * execution had fenced this one (new execution ID, generation + 1). Everything else is A's code.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const store = process.env['FAKE_LOCK_STORE'] ?? '';
const log = process.env['FAKE_LOCK_LOG'] ?? '';
const args = process.argv.slice(2);
const command = args[0] ?? '';
if (store === '') {
  process.stderr.write('FAKE_LOCK_STORE is required\n');
  process.exit(2);
}
if (log !== '') {
  appendFileSync(log, `${command}\n`);
}

if (command === 'steal') {
  const file = join(store, 'locks', `${args[1] ?? 'dev'}.json`);
  const current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileSync(
    file,
    JSON.stringify({
      ...current,
      execution_id: crypto.randomUUID(),
      fencing_generation: Number(current['fencing_generation']) + 1,
    }),
  );
  process.exit(0);
}

const cli = join(import.meta.dir, '..', '..', '..', 'cloud', 'src', 'testing', 'file-store-cli.ts');
const offset =
  command === 'fence' && process.env['FAKE_LOCK_FENCE_REFUSE'] !== '1' ? String(2 * 3600) : '0';
const result = spawnSync(process.execPath, [cli, 'operation-lock', ...args], {
  stdio: 'inherit',
  env: {
    ...process.env,
    FORUMKIT_TEST_STORE_DIR: store,
    FORUMKIT_TEST_CLOCK_OFFSET_SECONDS: offset,
  },
});
process.exit(result.status ?? 1);
