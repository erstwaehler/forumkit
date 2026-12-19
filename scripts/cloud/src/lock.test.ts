import { describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import { getControl, setControl } from './control';
import { acquire, assertOwner, fence, pause, readLock, release } from './lock';
import { harness, run } from './testing/fakes';

describe('environment mutation lock', () => {
  test('first acquisition uses a create-only write and later ones increase the fencing generation', async () => {
    const h = harness();
    const deps = h.deps();
    const a = await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e1', owner: 'x' }),
    );
    expect(a.fencing_generation).toBe(1);
    await Effect.runPromise(release(deps, 'dev', a));
    const b = await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-b', executionId: 'e2', owner: 'x' }),
    );
    expect(b.fencing_generation).toBe(2);
  });

  test('a held lock is never taken by another operation, however old its heartbeat', async () => {
    const h = harness();
    const deps = h.deps();
    await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e1', owner: 'x' }),
    );
    h.clock.advance(86_400);
    const other = await run(
      acquire(deps, 'dev', { operationId: 'op-b', executionId: 'e2', owner: 'y' }),
    );
    expect(Result.isFailure(other) && other.failure.code).toBe('lock-held');
  });

  test('two concurrent first acquisitions cannot both win', async () => {
    const h = harness();
    const deps = h.deps();
    const [x, y] = await Promise.all([
      run(acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e1', owner: 'x' })),
      run(acquire(deps, 'dev', { operationId: 'op-b', executionId: 'e2', owner: 'y' })),
    ]);
    expect([Result.isSuccess(x), Result.isSuccess(y)].filter(Boolean)).toHaveLength(1);
  });

  test('a clean pause can be resumed only by the same operation', async () => {
    const h = harness();
    const deps = h.deps();
    const a = await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e1', owner: 'x' }),
    );
    await Effect.runPromise(pause(deps, 'dev', a));
    const other = await run(
      acquire(deps, 'dev', { operationId: 'op-b', executionId: 'e2', owner: 'y' }),
    );
    expect(Result.isFailure(other) && other.failure.code).toBe('lock-held');
    const same = await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e3', owner: 'x' }),
    );
    expect(same.fencing_generation).toBe(2);
    const old = await run(assertOwner(deps, 'dev', a));
    expect(Result.isFailure(old) && old.failure.code).toBe('fenced');
  });

  test('fencing writes an audit record and refuses the wrong prior execution', async () => {
    const h = harness();
    const deps = h.deps();
    await Effect.runPromise(
      acquire(deps, 'dev', { operationId: 'op-a', executionId: 'e1', owner: 'x' }),
    );
    h.clock.advance(4000);
    const wrong = await run(
      fence(deps, 'dev', {
        priorExecutionId: 'e9',
        newExecutionId: 'e2',
        owner: 'y',
        confirmPriorTerminated: true,
        reason: 'runner cancelled by operator',
      }),
    );
    expect(Result.isFailure(wrong) && wrong.failure.code).toBe('stale-lock-unproven');
    const ok = await Effect.runPromise(
      fence(deps, 'dev', {
        priorExecutionId: 'e1',
        newExecutionId: 'e2',
        owner: 'y',
        confirmPriorTerminated: true,
        reason: 'runner cancelled by operator',
      }),
    );
    expect(ok.fencing_generation).toBe(2);
    const current = await Effect.runPromise(readLock(deps, 'dev'));
    expect(current?.record.execution_id).toBe('e2');
    expect([...h.store.objects.keys()].filter((k) => k.startsWith('audit/dev/'))).toHaveLength(1);
  });
});

describe('environment-control', () => {
  test('defaults to dead and uses conditional writes', async () => {
    const h = harness();
    const deps = h.deps();
    const initial = await Effect.runPromise(getControl(deps.store, 'dev'));
    expect(initial.record.desired_mode).toBe('dead');
    await Effect.runPromise(
      setControl(deps, 'dev', 'slim', 'op-1', { etag: initial.etag, generation: 0 }),
    );
    const stale = await run(
      setControl(deps, 'dev', 'live', 'op-2', { etag: initial.etag, generation: 0 }),
    );
    expect(Result.isFailure(stale) && stale.failure.code).toBe('operation-conflict');
    const now = await Effect.runPromise(getControl(deps.store, 'dev'));
    expect(now.record).toMatchObject({
      schema: 1,
      desired_mode: 'slim',
      generation: 1,
      operation_id: 'op-1',
    });
  });
});
