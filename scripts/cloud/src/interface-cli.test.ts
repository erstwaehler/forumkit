import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { parseEnvelope } from './contract';
import { environmentControl, operationLock, runContract } from './interface-cli';
import { harness } from './testing/fakes';

// Exercises the command-line contract FK-003C calls (lifecycle contract v1).
function cli() {
  const h = harness();
  const deps = () => Effect.succeed({ store: h.store, clock: h.clock });
  const lock = async (...argv: string[]) => {
    const { line, exitCode } = await runContract(operationLock(argv, deps));
    return { exitCode, envelope: parseEnvelope(line) };
  };
  const control = async (...argv: string[]) => {
    const { line, exitCode } = await runContract(environmentControl(argv, deps));
    return { exitCode, envelope: parseEnvelope(line) };
  };
  return { h, lock, control };
}

function owner(op: string, exec: string, gen: number) {
  return ['--operation-id', op, '--execution-id', exec, '--fencing-generation', String(gen)];
}

describe('operation-lock CLI (contract v1)', () => {
  test('read on a fresh environment returns null', async () => {
    const { lock } = cli();
    const r = await lock('read', '--env', 'dev', '--json');
    expect(r.exitCode).toBe(0);
    expect(r.envelope).toMatchObject({ ok: true, result: null });
  });

  test('acquire returns the owner handle with the fencing generation', async () => {
    const { lock } = cli();
    const r = await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'cloud',
      '--json',
    );
    expect(r.exitCode).toBe(0);
    expect(r.envelope).toMatchObject({
      ok: true,
      result: { operation_id: 'op-1', execution_id: 'e-1', fencing_generation: 1 },
    });
  });

  test('a second acquire by another operation exits 4', async () => {
    const { lock } = cli();
    await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'a',
    );
    const r = await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-2',
      '--execution-id',
      'e-2',
      '--owner',
      'b',
    );
    expect(r.exitCode).toBe(4);
    expect(r.envelope).toMatchObject({ ok: false, error: { kind: 'lock', code: 'lock-held' } });
  });

  test('assert with a stale generation exits 4 (fenced); the current one exits 0', async () => {
    const { lock } = cli();
    await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'a',
    );
    expect((await lock('assert', '--env', 'dev', ...owner('op-1', 'e-1', 1))).exitCode).toBe(0);
    const stale = await lock('assert', '--env', 'dev', ...owner('op-1', 'e-1', 2));
    expect(stale.exitCode).toBe(4);
    expect(stale.envelope).toMatchObject({ error: { code: 'fenced' } });
  });

  test('a nested child cannot release with a forged execution id', async () => {
    const { lock } = cli();
    await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'a',
    );
    expect((await lock('release', '--env', 'dev', ...owner('op-1', 'child', 1))).exitCode).toBe(4);
    expect((await lock('release', '--env', 'dev', ...owner('op-1', 'e-1', 1))).exitCode).toBe(0);
  });

  test('fence without attestation or of another operation exits 3, and takes nothing', async () => {
    const { h, lock } = cli();
    await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'a',
    );
    h.clock.advance(7200);
    const base = [
      'fence',
      '--env',
      'dev',
      '--prior-execution-id',
      'e-1',
      '--execution-id',
      'e-2',
      '--owner',
      'b',
      '--reason',
      'CI run cancelled by operator',
    ];
    expect((await lock(...base, '--operation-id', 'op-1')).exitCode).toBe(3);
    // A different operation's lock is never fenced: exit 4, nothing written.
    const other = await lock(...base, '--operation-id', 'op-9', '--confirm-prior-terminated');
    expect(other.exitCode).toBe(4);
    expect(other.envelope).toMatchObject({ error: { code: 'lock-held' } });
    expect(h.store.json<{ fencing_generation: number }>('locks/dev.json')?.fencing_generation).toBe(
      1,
    );
    const ok = await lock(...base, '--operation-id', 'op-1', '--confirm-prior-terminated');
    expect(ok.exitCode).toBe(0);
    expect(ok.envelope).toMatchObject({ result: { execution_id: 'e-2', fencing_generation: 2 } });
  });

  test('usage errors exit 2: positional environment, missing ids, auto-approve', async () => {
    const { lock } = cli();
    expect((await lock('read', 'dev')).exitCode).toBe(2);
    expect((await lock('acquire', '--env', 'dev', '--owner', 'a')).exitCode).toBe(2);
    expect((await lock('assert', '--env', 'dev', ...owner('op', 'e', 0))).exitCode).toBe(2);
    expect((await lock('release', '--env', 'dev', '--auto-approve')).exitCode).toBe(2);
    expect((await lock('read', '--env', 'staging')).exitCode).toBe(2);
  });
});

describe('environment-control CLI (contract v1)', () => {
  test('get defaults to dead; set needs the current owner', async () => {
    const { lock, control } = cli();
    expect((await control('get', '--env', 'dev')).envelope).toMatchObject({
      result: { desired_mode: 'dead' },
    });
    expect(
      (await control('set', '--env', 'dev', '--mode', 'slim', ...owner('op-1', 'e-1', 1))).exitCode,
    ).toBe(4);
    await lock(
      'acquire',
      '--env',
      'dev',
      '--operation-id',
      'op-1',
      '--execution-id',
      'e-1',
      '--owner',
      'a',
    );
    const set = await control('set', '--env', 'dev', '--mode', 'slim', ...owner('op-1', 'e-1', 1));
    expect(set.exitCode).toBe(0);
    expect((await control('get', '--env', 'dev')).envelope).toMatchObject({
      result: { desired_mode: 'slim', operation_id: 'op-1' },
    });
  });
});
