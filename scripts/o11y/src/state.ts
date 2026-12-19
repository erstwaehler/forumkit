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

/**
 * Adapter for the proposed cloud lock interface (`scripts/cloud/operation-lock acquire|assert|release`).
 * The command contract is a proposal to FK-003A and is not available yet, so every call fails closed.
 */
export class CloudOperationLock implements OperationLock {
  constructor(
    private readonly exec: Exec,
    private readonly environment: Environment,
    private readonly command: string,
  ) {}

  private async call(args: string[]): Promise<string> {
    const result = await this.exec([
      this.command,
      ...args,
      '--env',
      this.environment,
      '--json',
    ]).catch(() => undefined);
    if (result === undefined || result.code !== 0) {
      throw fail(
        'lock',
        'cloud_lock_unavailable',
        'cloud operation lock is unavailable; failing closed',
      );
    }
    return result.stdout;
  }

  async read(): Promise<LockRecord | undefined> {
    const out = await this.call(['read']);
    return out.trim() === '' ? undefined : (JSON.parse(out) as LockRecord);
  }

  async acquire(operationId: string, executionId: string): Promise<LockHandle> {
    const out = JSON.parse(
      await this.call(['acquire', '--operation-id', operationId, '--execution-id', executionId]),
    ) as { fencing_generation: number };
    return { operationId, executionId, fencingGeneration: out.fencing_generation };
  }

  async takeover(operationId: string, executionId: string): Promise<LockHandle> {
    const out = JSON.parse(
      await this.call(['fence', '--operation-id', operationId, '--execution-id', executionId]),
    ) as { fencing_generation: number };
    return { operationId, executionId, fencingGeneration: out.fencing_generation };
  }

  async assertOwned(handle: LockHandle): Promise<void> {
    await this.call([
      'assert',
      '--operation-id',
      handle.operationId,
      '--execution-id',
      handle.executionId,
      '--fencing-generation',
      String(handle.fencingGeneration),
    ]);
  }

  async release(handle: LockHandle): Promise<void> {
    await this.call([
      'release',
      '--operation-id',
      handle.operationId,
      '--execution-id',
      handle.executionId,
      '--fencing-generation',
      String(handle.fencingGeneration),
    ]);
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
