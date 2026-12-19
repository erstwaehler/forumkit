/**
 * Test double for FK-003A's `scripts/cloud/operation-lock` CLI. It implements the documented command surface and
 * the documented semantics (infrastructure/opentofu/docs/interfaces.md on feat/aws-opentofu-foundation) over a JSON
 * file, so FK-003C's adapter is exercised through a real subprocess. It is NOT FK-003A's implementation: the first
 * integration test must run the same cases against `scripts/cloud/operation-lock`.
 *
 * State: $FAKE_LOCK_FILE. Call log (one line per command): $FAKE_LOCK_LOG.
 * `steal` is test-only: another execution takes the lock (generation + 1), as a successful fence would.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

type Record_ = {
  schema: 1;
  environment: string;
  state: 'held' | 'paused' | 'released';
  operation_id: string | null;
  execution_id: string | null;
  owner: string | null;
  fencing_generation: number;
  acquired_at: string | null;
  heartbeat_at: string | null;
  lease_seconds: number;
};

const file = process.env['FAKE_LOCK_FILE'] ?? '';
const log = process.env['FAKE_LOCK_LOG'] ?? '';
const [command = '', environment = '', ...rest] = process.argv.slice(2);
if (log !== '') {
  appendFileSync(log, `${command}\n`);
}

const flag = (name: string): string | undefined => {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
};
const read = (): Record_ | null =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record_) : null;
const write = (record: Record_): void => writeFileSync(file, JSON.stringify(record));
const die = (error: string, message: string): never => {
  process.stderr.write(`${JSON.stringify({ error, message })}\n`);
  process.exit(1);
};
const handle = (record: Record_): string =>
  JSON.stringify({
    operation_id: record.operation_id,
    execution_id: record.execution_id,
    fencing_generation: record.fencing_generation,
  });
const now = (): string => new Date().toISOString();
const held = (
  operationId: string,
  executionId: string,
  owner: string,
  generation: number,
): Record_ => ({
  schema: 1,
  environment,
  state: 'held',
  operation_id: operationId,
  execution_id: executionId,
  owner,
  fencing_generation: generation,
  acquired_at: now(),
  heartbeat_at: now(),
  lease_seconds: 120,
});
const owned = (): Record_ => {
  const current = read();
  let given: { operation_id?: string; execution_id?: string; fencing_generation?: number };
  try {
    given = JSON.parse(flag('--owner-handle') ?? '');
  } catch {
    return die('usage', '--owner-handle must be JSON');
  }
  if (
    current === null ||
    current.state !== 'held' ||
    current.operation_id !== given.operation_id ||
    current.execution_id !== given.execution_id ||
    current.fencing_generation !== given.fencing_generation
  ) {
    return die('fenced', 'This execution no longer owns the environment lock.');
  }
  return current;
};

switch (command) {
  case 'status':
    process.stdout.write(`${JSON.stringify(read())}\n`);
    break;
  case 'acquire': {
    const operationId = flag('--operation-id') ?? die('usage', 'operation id');
    const owner = flag('--owner') ?? die('usage', 'owner');
    const current = read();
    if (current === null) {
      const record = held(operationId, crypto.randomUUID(), owner, 1);
      write(record);
      process.stdout.write(`${handle(record)}\n`);
      break;
    }
    if (current.state === 'held') {
      die(
        current.operation_id === operationId ? 'lock-held-by-prior-execution' : 'lock-held',
        'The environment is locked.',
      );
    }
    if (current.state === 'paused' && current.operation_id !== operationId) {
      die('lock-held', 'Another operation is paused.');
    }
    const record = held(operationId, crypto.randomUUID(), owner, current.fencing_generation + 1);
    write(record);
    process.stdout.write(`${handle(record)}\n`);
    break;
  }
  case 'assert':
    owned();
    process.stdout.write('{"owner":true}\n');
    break;
  case 'heartbeat': {
    const current = owned();
    write({ ...current, heartbeat_at: now() });
    process.stdout.write('{"heartbeat":true}\n');
    break;
  }
  case 'release': {
    const current = owned();
    write({
      ...current,
      state: 'released',
      operation_id: null,
      execution_id: null,
      owner: null,
      heartbeat_at: now(),
    });
    process.stdout.write('{"released":true}\n');
    break;
  }
  case 'fence': {
    const current = read();
    if (current?.state !== 'held') {
      die('stale-lock-unproven', 'There is no held lock to fence.');
    }
    const record = current as Record_;
    if (record.execution_id !== flag('--prior-execution')) {
      die('stale-lock-unproven', 'The named prior execution does not own the lock.');
    }
    if (!rest.includes('--confirm-prior-terminated')) {
      die('stale-lock-unproven', 'Fencing requires explicit confirmation.');
    }
    if ((flag('--reason') ?? '').trim().length < 10) {
      die('stale-lock-unproven', 'Fencing requires an audit reason.');
    }
    if (process.env['FAKE_LOCK_FENCE_REFUSE'] === '1') {
      die('stale-lock-unproven', 'The prior execution heartbeat is still within its lease.');
    }
    const next = {
      ...record,
      execution_id: crypto.randomUUID(),
      owner: flag('--owner') ?? '',
      fencing_generation: record.fencing_generation + 1,
      acquired_at: now(),
      heartbeat_at: now(),
    };
    write(next);
    process.stdout.write(`${handle(next)}\n`);
    break;
  }
  case 'steal': {
    const current = read() as Record_;
    write({
      ...current,
      execution_id: crypto.randomUUID(),
      fencing_generation: current.fencing_generation + 1,
    });
    break;
  }
  default:
    die('usage', 'unknown command');
}
