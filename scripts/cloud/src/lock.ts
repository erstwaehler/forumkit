import { Effect } from 'effect';
import { readJsonObject, writeJsonObject } from './json-store';
import type { Clock, ObjectStore } from './ports';
import { type CloudError, type Environment, fail, type OwnerHandle } from './types';

/**
 * Per-environment mutation lock at locks/<env>.json in the bootstrap bucket.
 *
 * The object is never deleted; release writes state=released so the fencing
 * generation keeps increasing across acquisitions. Every write is an S3
 * conditional write (If-None-Match for the first, If-Match afterwards).
 *
 * - held:     an execution owns the lock and may be writing.
 * - paused:   the owner stopped cleanly (for example awaiting approval) and is
 *             provably not writing; the same operation may resume with a new
 *             fencing generation.
 * - released: free.
 *
 * Lease expiry alone never transfers ownership. Taking over a `held` lock
 * requires `fence`, which demands proof that the prior writer stopped.
 */

export const LOCK_SCHEMA = 1;
export const LEASE_SECONDS = 120;
/** Maximum credential lifetime of the controller role (max_session_duration). */
export const MAX_CREDENTIAL_SECONDS = 3600;

export interface LockRecord {
  readonly schema: typeof LOCK_SCHEMA;
  readonly environment: Environment;
  readonly state: 'held' | 'paused' | 'released';
  readonly operation_id: string | null;
  readonly execution_id: string | null;
  readonly owner: string | null;
  readonly fencing_generation: number;
  readonly acquired_at: string | null;
  readonly heartbeat_at: string | null;
  readonly lease_seconds: number;
}

export interface LockDeps {
  readonly store: ObjectStore;
  readonly clock: Clock;
}

export function lockKey(environment: Environment): string {
  return `locks/${environment}.json`;
}

export function readLock(
  deps: { readonly store: ObjectStore },
  environment: Environment,
): Effect.Effect<{ record: LockRecord; etag: string } | null, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readJsonObject<LockRecord>(deps.store, lockKey(environment));
    return current ? { record: current.value, etag: current.etag } : null;
  });
}

function held(
  deps: LockDeps,
  environment: Environment,
  operationId: string,
  executionId: string,
  owner: string,
  generation: number,
): LockRecord {
  const now = deps.clock.now().toISOString();
  return {
    schema: LOCK_SCHEMA,
    environment,
    state: 'held',
    operation_id: operationId,
    execution_id: executionId,
    owner,
    fencing_generation: generation,
    acquired_at: now,
    heartbeat_at: now,
    lease_seconds: LEASE_SECONDS,
  };
}

/**
 * Acquire for a new operation, or resume a cleanly paused one. Never takes
 * over a lock held by a different (possibly live) execution.
 */
export function acquire(
  deps: LockDeps,
  environment: Environment,
  request: { operationId: string; executionId: string; owner: string },
): Effect.Effect<OwnerHandle, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readLock(deps, environment);
    if (!current) {
      const record = held(
        deps,
        environment,
        request.operationId,
        request.executionId,
        request.owner,
        1,
      );
      yield* writeJsonObject(deps.store, lockKey(environment), record, { ifNoneMatch: '*' }).pipe(
        Effect.mapError(lostRace),
      );
      return handleOf(record);
    }
    const { record, etag } = current;
    if (record.state === 'held') {
      if (record.operation_id === request.operationId) {
        return yield* Effect.fail(
          fail(
            'lock-held-by-prior-execution',
            `Operation ${record.operation_id} is held by execution ${record.execution_id} (generation ${record.fencing_generation}). ` +
              'Resume requires fencing that execution first (--fence-execution with proof it stopped).',
          ),
        );
      }
      return yield* Effect.fail(
        fail(
          'lock-held',
          `The ${environment} environment is locked by operation ${record.operation_id}. Wait for it, resume it, or run cloud-recover.`,
        ),
      );
    }
    if (record.state === 'paused' && record.operation_id !== request.operationId) {
      return yield* Effect.fail(
        fail(
          'lock-held',
          `Operation ${record.operation_id} is paused awaiting approval. Resume or recover it before starting another.`,
        ),
      );
    }
    const next = held(
      deps,
      environment,
      request.operationId,
      request.executionId,
      request.owner,
      record.fencing_generation + 1,
    );
    yield* writeJsonObject(deps.store, lockKey(environment), next, { ifMatch: etag }).pipe(
      Effect.mapError(lostRace),
    );
    return handleOf(next);
  });
}

function lostRace(error: CloudError): CloudError {
  return error.code === 'precondition-failed'
    ? fail('lock-held', 'Another execution changed the lock concurrently.')
    : error;
}

function handleOf(record: LockRecord): OwnerHandle {
  return {
    operation_id: record.operation_id ?? '',
    execution_id: record.execution_id ?? '',
    fencing_generation: record.fencing_generation,
  };
}

/** Checked before every side effect. Exits if this execution was fenced. */
export function assertOwner(
  deps: LockDeps,
  environment: Environment,
  owner: OwnerHandle,
): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readLock(deps, environment);
    if (
      current?.record.state !== 'held' ||
      current.record.execution_id !== owner.execution_id ||
      current.record.operation_id !== owner.operation_id ||
      current.record.fencing_generation !== owner.fencing_generation
    ) {
      return yield* Effect.fail(
        fail(
          'fenced',
          'This execution no longer owns the environment lock. Stopping without side effects.',
        ),
      );
    }
    return current.etag;
  });
}

export function heartbeat(
  deps: LockDeps,
  environment: Environment,
  owner: OwnerHandle,
): Effect.Effect<void, CloudError> {
  return transition(deps, environment, owner, (record) => ({
    ...record,
    heartbeat_at: deps.clock.now().toISOString(),
  }));
}

/** Clean pause: the execution stops writing and exits. */
export function pause(deps: LockDeps, environment: Environment, owner: OwnerHandle) {
  return transition(deps, environment, owner, (record) => ({
    ...record,
    state: 'paused' as const,
  }));
}

export function release(deps: LockDeps, environment: Environment, owner: OwnerHandle) {
  return transition(deps, environment, owner, (record) => ({
    ...record,
    state: 'released' as const,
    operation_id: null,
    execution_id: null,
    owner: null,
    heartbeat_at: deps.clock.now().toISOString(),
  }));
}

function transition(
  deps: LockDeps,
  environment: Environment,
  owner: OwnerHandle,
  update: (record: LockRecord) => LockRecord,
): Effect.Effect<void, CloudError> {
  return Effect.gen(function* () {
    const etag = yield* assertOwner(deps, environment, owner);
    const current = yield* readLock(deps, environment);
    if (!current || current.etag !== etag) {
      return yield* Effect.fail(fail('fenced', 'The lock changed while updating it.'));
    }
    yield* writeJsonObject(deps.store, lockKey(environment), update(current.record), {
      ifMatch: etag,
    }).pipe(
      Effect.mapError((error) =>
        error.code === 'precondition-failed'
          ? fail('fenced', 'The lock changed while updating it.')
          : error,
      ),
    );
  });
}

export interface FenceRequest {
  /** When set, the held lock must belong to this operation (resume, never a different operation). */
  readonly operationId?: string;
  readonly priorExecutionId: string;
  readonly newExecutionId: string;
  readonly owner: string;
  /** Operator attests the prior process is terminated (for example the CI run was cancelled). */
  readonly confirmPriorTerminated: boolean;
  readonly reason: string;
}

/**
 * Explicit, audited takeover of a lock held by an execution that stopped
 * without releasing it. Requires: the named prior execution, an operator
 * attestation, a heartbeat older than the lease, the prior credentials'
 * maximum lifetime to have elapsed since its last heartbeat (so no write can
 * still be in flight), and no OpenTofu state lock file for this environment.
 */
export function fence(
  deps: LockDeps,
  environment: Environment,
  request: FenceRequest,
): Effect.Effect<OwnerHandle, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readLock(deps, environment);
    if (current?.record.state !== 'held') {
      return yield* Effect.fail(fail('stale-lock-unproven', 'There is no held lock to fence.'));
    }
    const { record, etag } = current;
    if (request.operationId !== undefined && record.operation_id !== request.operationId) {
      // Refused before anything is written: fencing never adopts another operation's lock.
      return yield* Effect.fail(
        fail('lock-held', 'The held lock belongs to a different operation; not fencing it.'),
      );
    }
    if (record.execution_id !== request.priorExecutionId) {
      return yield* Effect.fail(
        fail(
          'stale-lock-unproven',
          'The named prior execution does not own the lock. Refusing to fence.',
        ),
      );
    }
    if (!request.confirmPriorTerminated) {
      return yield* Effect.fail(
        fail(
          'stale-lock-unproven',
          'Fencing requires explicit confirmation that the prior execution terminated.',
        ),
      );
    }
    if (request.reason.trim().length < 10) {
      return yield* Effect.fail(fail('stale-lock-unproven', 'Fencing requires an audit reason.'));
    }
    const last = Date.parse(record.heartbeat_at ?? record.acquired_at ?? '');
    const ageSeconds = (deps.clock.now().getTime() - last) / 1000;
    if (!Number.isFinite(ageSeconds) || ageSeconds < record.lease_seconds) {
      return yield* Effect.fail(
        fail('stale-lock-unproven', 'The prior execution heartbeat is still within its lease.'),
      );
    }
    if (ageSeconds < MAX_CREDENTIAL_SECONDS) {
      return yield* Effect.fail(
        fail(
          'stale-lock-unproven',
          `The prior execution's credentials may still be valid for ${Math.ceil(MAX_CREDENTIAL_SECONDS - ageSeconds)} s. ` +
            'Wait for them to expire (or revoke the role sessions) before fencing.',
        ),
      );
    }
    const tofuLocks = (yield* deps.store.list(`${environment}/`)).filter((k) =>
      k.endsWith('.tflock'),
    );
    if (tofuLocks.length > 0) {
      return yield* Effect.fail(
        fail(
          'stale-lock-unproven',
          'An OpenTofu state lock is still present; an apply may be in flight.',
        ),
      );
    }
    const now = deps.clock.now().toISOString();
    const next: LockRecord = {
      ...record,
      state: 'held',
      execution_id: request.newExecutionId,
      owner: request.owner,
      fencing_generation: record.fencing_generation + 1,
      acquired_at: now,
      heartbeat_at: now,
    };
    yield* writeJsonObject(
      deps.store,
      `audit/${environment}/${now.replaceAll(':', '-')}-fence-${record.operation_id}.json`,
      {
        schema: 1,
        action: 'fence',
        environment,
        operation_id: record.operation_id,
        prior_execution_id: record.execution_id,
        prior_generation: record.fencing_generation,
        new_execution_id: request.newExecutionId,
        new_generation: next.fencing_generation,
        owner: request.owner,
        reason: request.reason,
        heartbeat_age_seconds: Math.floor(ageSeconds),
        at: now,
      },
      { ifNoneMatch: '*' },
    );
    yield* writeJsonObject(deps.store, lockKey(environment), next, { ifMatch: etag }).pipe(
      Effect.mapError(lostRace),
    );
    return handleOf(next);
  });
}
