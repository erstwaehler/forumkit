import { open, readdir, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fail } from './errors';
import type { Environment } from './manifest';
import { type Exec, ensureDir, readJson, writeJsonAtomic } from './util';

export type LockRecord = {
  readonly environment: Environment;
  readonly operation_id: string;
  readonly execution_id: string;
  readonly fencing_generation: number;
  readonly owner: { readonly pid: number; readonly host: string };
  readonly acquired_at: string;
  readonly heartbeat_at: string;
};

export type LockHandle = {
  readonly operationId: string;
  readonly executionId: string;
  readonly fencingGeneration: number;
};

/**
 * Per-environment mutation lock with fencing generations. The local implementation below is the test and
 * development adapter. Production uses the cloud-owned lock (FK-003A `scripts/cloud/operation-lock`);
 * CloudOperationLock adapts that proposed contract and fails closed when it is unavailable.
 */
export interface OperationLock {
  read(): Promise<LockRecord | undefined>;
  acquire(operationId: string, executionId: string): Promise<LockHandle>;
  /** Replace a dead writer. Must prove the previous execution has terminated before bumping generation. */
  takeover(operationId: string, executionId: string): Promise<LockHandle>;
  assertOwned(handle: LockHandle): Promise<void>;
  release(handle: LockHandle): Promise<void>;
}

export type PidProbe = (pid: number, host: string) => boolean;

export const defaultPidProbe: PidProbe = (pid, host) => {
  if (host !== hostname()) {
    return true; // cannot prove a remote writer is dead: assume alive (fail closed)
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
};

export class LocalOperationLock implements OperationLock {
  constructor(
    private readonly directory: string,
    private readonly environment: Environment,
    private readonly now: () => Date,
    private readonly isAlive: PidProbe = defaultPidProbe,
    private readonly pid: number = process.pid,
  ) {}

  private get lockPath(): string {
    return join(this.directory, 'lock.json');
  }

  private get fencingPath(): string {
    return join(this.directory, 'fencing.json');
  }

  async read(): Promise<LockRecord | undefined> {
    return readJson<LockRecord>(this.lockPath);
  }

  private async nextGeneration(): Promise<number> {
    const current = (await readJson<{ generation: number }>(this.fencingPath))?.generation ?? 0;
    const next = current + 1;
    await writeJsonAtomic(this.fencingPath, { generation: next });
    return next;
  }

  private record(operationId: string, executionId: string, generation: number): LockRecord {
    const at = this.now().toISOString();
    return {
      environment: this.environment,
      operation_id: operationId,
      execution_id: executionId,
      fencing_generation: generation,
      owner: { pid: this.pid, host: hostname() },
      acquired_at: at,
      heartbeat_at: at,
    };
  }

  async acquire(operationId: string, executionId: string): Promise<LockHandle> {
    await ensureDir(this.directory);
    const generation = await this.nextGeneration();
    const record = this.record(operationId, executionId, generation);
    try {
      // `wx` makes creation conditional on the lock not existing (the S3 If-None-Match analogue).
      const file = await open(this.lockPath, 'wx', 0o640);
      await file.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await file.close();
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') {
        const holder = await this.read();
        throw fail(
          'lock',
          'lock_held',
          `environment mutation lock is held by operation ${holder?.operation_id ?? 'unknown'}`,
        );
      }
      throw error;
    }
    return { operationId, executionId, fencingGeneration: generation };
  }

  async takeover(operationId: string, executionId: string): Promise<LockHandle> {
    const holder = await this.read();
    if (holder === undefined) {
      return this.acquire(operationId, executionId);
    }
    if (this.isAlive(holder.owner.pid, holder.owner.host)) {
      throw fail(
        'lock',
        'writer_not_fenced',
        'the previous controller cannot be proven terminated; refusing to take over the lock',
      );
    }
    const generation = await this.nextGeneration();
    await writeJsonAtomic(this.lockPath, this.record(operationId, executionId, generation));
    return { operationId, executionId, fencingGeneration: generation };
  }

  async assertOwned(handle: LockHandle): Promise<void> {
    const holder = await this.read();
    if (
      holder === undefined ||
      holder.execution_id !== handle.executionId ||
      holder.fencing_generation !== handle.fencingGeneration
    ) {
      throw fail('lock', 'fenced', 'this execution no longer owns the mutation lock');
    }
    await writeJsonAtomic(this.lockPath, { ...holder, heartbeat_at: this.now().toISOString() });
  }

  async release(handle: LockHandle): Promise<void> {
    await this.assertOwned(handle);
    await rm(this.lockPath, { force: true });
  }
}

/** The owner handle FK-003A's lock prints and expects back (`--owner-handle '<json>'`). */
export type OwnerHandleJson = {
  readonly operation_id: string;
  readonly execution_id: string;
  readonly fencing_generation: number;
};

export const toOwnerHandleJson = (handle: LockHandle): OwnerHandleJson => ({
  operation_id: handle.operationId,
  execution_id: handle.executionId,
  fencing_generation: handle.fencingGeneration,
});

export const fromOwnerHandleJson = (value: unknown): LockHandle => {
  const parsed = value as Partial<OwnerHandleJson> | null;
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    typeof parsed.operation_id !== 'string' ||
    parsed.operation_id === '' ||
    typeof parsed.execution_id !== 'string' ||
    parsed.execution_id === '' ||
    !Number.isInteger(parsed.fencing_generation) ||
    (parsed.fencing_generation as number) < 1
  ) {
    throw fail('usage', 'bad_owner_handle', 'owner handle is not a valid lock handle');
  }
  return {
    operationId: parsed.operation_id,
    executionId: parsed.execution_id,
    fencingGeneration: parsed.fencing_generation as number,
  };
};

/** Owner flags of lifecycle contract v1 (replace the former --owner-handle JSON). */
const ownerFlags = (handle: LockHandle): string[] => [
  '--operation-id',
  handle.operationId,
  '--execution-id',
  handle.executionId,
  '--fencing-generation',
  String(handle.fencingGeneration),
];

/** Operator-supplied proof for taking over a lock whose holder stopped without releasing it. */
export type FenceRequest = {
  readonly priorExecutionId: string;
  readonly confirmPriorTerminated: boolean;
  readonly reason: string;
};

/**
 * Adapter for FK-003A's single environment lock (`scripts/cloud/operation-lock`, `locks/<env>.json` in the
 * bootstrap bucket, S3 conditional writes, monotonic fencing generation). FK-003C has no lock of its own in the
 * cloud: it only calls this CLI. Contract: infrastructure/opentofu/docs/interfaces.md (FK-003A).
 *
 *   operation-lock status    <env>
 *   operation-lock acquire   <env> --operation-id <id> --owner <name>        -> owner handle JSON
 *   operation-lock assert    <env> --owner-handle '<json>'
 *   operation-lock heartbeat <env> --owner-handle '<json>'
 *   operation-lock release   <env> --owner-handle '<json>'
 *   operation-lock fence     <env> --prior-execution <id> --owner <name> --confirm-prior-terminated --reason <text>
 *
 * Every failure is mapped to a lock error (exit 4) or fails closed as `cloud_lock_unavailable`. This adapter never
 * attests that a prior writer terminated: takeover needs an operator-supplied FenceRequest, and FK-003A decides.
 */
export class CloudOperationLock implements OperationLock {
  constructor(
    private readonly exec: Exec,
    private readonly environment: Environment,
    private readonly command: string,
    private readonly fenceRequest?: FenceRequest,
  ) {}

  private async call(args: string[]): Promise<string> {
    const unavailable = () =>
      fail('lock', 'cloud_lock_unavailable', 'cloud operation lock is unavailable; failing closed');
    let result: Awaited<ReturnType<Exec>>;
    try {
      result = await this.exec([
        this.command,
        args[0] as string,
        ...args.slice(1),
        '--env',
        this.environment,
        '--json',
      ]);
    } catch {
      throw unavailable();
    }
    // forumkit-lifecycle/v1: the last non-empty stdout line is the envelope, and it must agree with the exit code.
    let envelope: { contract?: string; ok?: boolean; result?: unknown; error?: { code?: string } } =
      {};
    try {
      envelope = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop() ?? '');
    } catch {
      throw unavailable();
    }
    if (envelope.contract !== 'forumkit-lifecycle/v1' || typeof envelope.ok !== 'boolean') {
      throw unavailable();
    }
    if (result.code === 0 && envelope.ok) {
      return JSON.stringify(envelope.result ?? null);
    }
    if (result.code === 0 || envelope.ok) {
      throw unavailable();
    }
    const code = envelope.error?.code ?? '';
    if (code === 'fenced') {
      throw fail('lock', 'fenced', 'this execution no longer owns the environment lock');
    }
    if (code === 'lock-held' || code === 'lock-held-by-prior-execution') {
      throw fail('lock', 'lock_held', `environment lock is not available (${code})`);
    }
    if (code === 'stale-lock-unproven') {
      throw fail(
        'lock',
        'writer_not_fenced',
        'the prior controller cannot be proven terminated; refusing to take over the lock',
      );
    }
    throw unavailable();
  }

  private handleFrom(output: string, operationId: string): LockHandle {
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch {
      throw fail('lock', 'cloud_lock_unavailable', 'cloud lock returned an unreadable handle');
    }
    const handle = fromOwnerHandleJson(parsed);
    if (handle.operationId !== operationId) {
      throw fail(
        'lock',
        'lock_held',
        'the environment lock belongs to a different operation; not adopting it',
      );
    }
    return handle;
  }

  async read(): Promise<LockRecord | undefined> {
    const out = (await this.call(['read'])).trim();
    if (out === '' || out === 'null') {
      return undefined;
    }
    const record = JSON.parse(out) as {
      state: string;
      operation_id: string | null;
      execution_id: string | null;
      owner: string | null;
      fencing_generation: number;
      acquired_at: string | null;
      heartbeat_at: string | null;
    };
    if (record.state === 'released' || record.operation_id === null) {
      return undefined;
    }
    return {
      environment: this.environment,
      operation_id: record.operation_id,
      execution_id: record.execution_id ?? '',
      fencing_generation: record.fencing_generation,
      owner: { pid: 0, host: record.owner ?? '' },
      acquired_at: record.acquired_at ?? '',
      heartbeat_at: record.heartbeat_at ?? '',
    };
  }

  async acquire(operationId: string, executionId: string): Promise<LockHandle> {
    const out = await this.call([
      'acquire',
      '--operation-id',
      operationId,
      '--execution-id',
      executionId,
      '--owner',
      `forumkit-o11y:${executionId}`,
    ]);
    return this.handleFrom(out, operationId);
  }

  /**
   * Resume a stopped operation. A `paused` or `released` lock re-acquires with a higher generation; a `held` lock
   * is only taken over through FK-003A's audited `fence`, which needs the operator-supplied proof below.
   */
  async takeover(operationId: string, executionId: string): Promise<LockHandle> {
    try {
      return await this.acquire(operationId, executionId);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'lock_held') {
        throw error;
      }
    }
    if (this.fenceRequest === undefined || !this.fenceRequest.confirmPriorTerminated) {
      throw fail(
        'lock',
        'writer_not_fenced',
        'the lock is held by a previous execution; resume needs --fence-prior-execution, --confirm-prior-terminated and --fence-reason',
      );
    }
    const out = await this.call([
      'fence',
      '--operation-id',
      operationId,
      '--prior-execution-id',
      this.fenceRequest.priorExecutionId,
      '--execution-id',
      executionId,
      '--owner',
      `forumkit-o11y:${executionId}`,
      '--confirm-prior-terminated',
      '--reason',
      this.fenceRequest.reason,
    ]);
    return this.handleFrom(out, operationId);
  }

  async assertOwned(handle: LockHandle): Promise<void> {
    await this.call(['assert', ...ownerFlags(handle)]);
    await this.call(['heartbeat', ...ownerFlags(handle)]);
  }

  async release(handle: LockHandle): Promise<void> {
    await this.call(['release', ...ownerFlags(handle)]);
  }
}

/**
 * Lock for a nested operation (for example a freeze run for FK-003A's `dead` transition). The parent owns the
 * environment lock: this child may only verify the parent's handle before each phase. It can never acquire,
 * take over, or release it.
 */
export class NestedOwnerLock implements OperationLock {
  constructor(private readonly verifier: OperationLock) {}

  read(): Promise<LockRecord | undefined> {
    return this.verifier.read();
  }

  acquire(): Promise<LockHandle> {
    throw fail('lock', 'nested_lock_misuse', 'a nested operation must not acquire the parent lock');
  }

  takeover(): Promise<LockHandle> {
    throw fail(
      'lock',
      'nested_lock_misuse',
      'a nested operation must not take over the parent lock',
    );
  }

  assertOwned(handle: LockHandle): Promise<void> {
    return this.verifier.assertOwned(handle);
  }

  release(): Promise<void> {
    throw fail('lock', 'nested_lock_misuse', 'a nested operation must not release the parent lock');
  }
}

export type Outcome = 'in_progress' | 'complete' | 'aborted' | 'rolled_back' | 'recovery_required';
export type PhaseState = 'in_progress' | 'done' | 'failed';
export type OperationKind = 'backup' | 'freeze' | 'down' | 'up' | 'restore' | 'recover';

export type OperationRecord = {
  schema: 1;
  operation_id: string;
  kind: OperationKind;
  environment: Environment;
  controller: { execution_id: string; fencing_generation: number };
  /** Set for a nested operation inheriting a Cloud lock. The child cannot release that lock. */
  parent: { operation_id: string; fencing_generation: number } | null;
  outcome: Outcome;
  phases: Record<string, { state: PhaseState; at: string; detail?: string }>;
  services: Record<string, { state: 'running' | 'stopped' | 'unknown'; at: string }>;
  collector_stopped_at: string | null;
  backup_id: string | null;
  manifest_key: string | null;
  manifest_version_id: string | null;
  attempts: Record<string, number>;
  /** Non-secret journal facts (source digests, flush results) that resume must re-verify. */
  notes: Record<string, string>;
  failed_phase: string | null;
  recovery: { result: 'restored' | 'failed'; at: string } | null;
  created_at: string;
  updated_at: string;
};

export type EnvState = {
  schema: 1;
  environment: Environment;
  runtime: 'running' | 'stopped' | 'frozen' | 'unknown';
  /** True only after a verified clean stop (down/freeze/backup restart). Required to archive stopped data. */
  clean_stop: boolean;
  in_progress_operation: string | null;
  frozen: { operation_id: string; backup_id: string } | null;
  last_backup: { backup_id: string; at: string; kind: 'backup' | 'freeze' } | null;
  updated_at: string;
};

export class StateStore {
  /**
   * Verifies, before every journaled phase, that this execution still owns the environment lock. A fenced
   * execution therefore stops before its next side effect. Set by `withOperation` for the operation's duration.
   */
  guard: (() => Promise<void>) | undefined;

  constructor(
    readonly directory: string,
    private readonly environment: Environment,
    readonly now: () => Date,
  ) {}

  private operationPath(id: string): string {
    return join(this.directory, 'operations', `${id}.json`);
  }

  async loadOperation(id: string): Promise<OperationRecord | undefined> {
    return readJson<OperationRecord>(this.operationPath(id));
  }

  async saveOperation(record: OperationRecord): Promise<void> {
    record.updated_at = this.now().toISOString();
    await writeJsonAtomic(this.operationPath(record.operation_id), record);
  }

  newOperation(
    kind: OperationKind,
    operationId: string,
    controller: LockHandle,
    parent: OperationRecord['parent'] = null,
  ): OperationRecord {
    const at = this.now().toISOString();
    return {
      schema: 1,
      operation_id: operationId,
      kind,
      environment: this.environment,
      controller: {
        execution_id: controller.executionId,
        fencing_generation: controller.fencingGeneration,
      },
      parent,
      outcome: 'in_progress',
      phases: {},
      services: {},
      collector_stopped_at: null,
      backup_id: null,
      manifest_key: null,
      manifest_version_id: null,
      attempts: {},
      notes: {},
      failed_phase: null,
      recovery: null,
      created_at: at,
      updated_at: at,
    };
  }

  async listOperations(): Promise<OperationRecord[]> {
    let names: string[];
    try {
      names = await readdir(join(this.directory, 'operations'));
    } catch {
      return [];
    }
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith('.json'))
        .map((name) => readJson<OperationRecord>(join(this.directory, 'operations', name))),
    );
    return records.filter((r): r is OperationRecord => r !== undefined);
  }

  async loadEnv(): Promise<EnvState> {
    return (
      (await readJson<EnvState>(join(this.directory, 'current.json'))) ?? {
        schema: 1,
        environment: this.environment,
        runtime: 'unknown',
        clean_stop: false,
        in_progress_operation: null,
        frozen: null,
        last_backup: null,
        updated_at: this.now().toISOString(),
      }
    );
  }

  async updateEnv(patch: Partial<EnvState>): Promise<EnvState> {
    const next = { ...(await this.loadEnv()), ...patch, updated_at: this.now().toISOString() };
    await writeJsonAtomic(join(this.directory, 'current.json'), next);
    return next;
  }
}

/** Phase-journaling helper: a phase already `done` is skipped on resume. */
export async function runPhase<T>(
  store: StateStore,
  record: OperationRecord,
  name: string,
  work: () => Promise<T>,
  options: { readonly always?: boolean } = {},
): Promise<T | undefined> {
  const existing = record.phases[name];
  if (existing?.state === 'done' && options.always !== true) {
    return undefined;
  }
  // Fencing check before any side effect of this phase (and before the journal records it as started).
  await store.guard?.();
  record.phases[name] = { state: 'in_progress', at: store.now().toISOString() };
  await store.saveOperation(record);
  try {
    const result = await work();
    record.phases[name] = { state: 'done', at: store.now().toISOString() };
    await store.saveOperation(record);
    return result;
  } catch (error) {
    record.phases[name] = {
      state: 'failed',
      at: store.now().toISOString(),
      detail: error instanceof Error ? error.message.slice(0, 300) : 'failed',
    };
    record.failed_phase = name;
    await store.saveOperation(record);
    throw error;
  }
}
