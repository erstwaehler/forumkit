import { join } from 'node:path';
import { createArchive, putAsset, verifyAssets } from './archive';
import {
  type DataLayout,
  type ImagePin,
  TEMPO_FLUSH_CHECK_SECONDS,
  TEMPO_FLUSH_OP_TIMEOUT_SECONDS,
  TEMPO_MAX_TRACE_LIVE_SECONDS,
} from './config';
import { fail, O11yError } from './errors';
import { knownObjectHashes } from './known-hashes';
import {
  ARCHIVE_ROLES,
  type ArchiveAsset,
  type ArchiveRole,
  type BaselineProbe,
  type ComponentRecord,
  DATA_ROLES,
  type DataRole,
  type Environment,
  MANIFEST_VERSION,
  type Manifest,
  type ManifestBody,
  manifestKey,
  type ObjectEntry,
  parseManifest,
  sealManifest,
  WAL_PATHS,
} from './manifest';
import type { ObjectSource, ObjectStage } from './objects';
import { type Runtime, SERVICES, type ServiceName, waitReady } from './runtime';
import {
  type EnvState,
  type LockHandle,
  type OperationKind,
  type OperationLock,
  type OperationRecord,
  runPhase,
  type StateStore,
} from './state';
import type { ArchiveStore } from './store';
import {
  type Clock,
  type Exec,
  ensureDir,
  exists,
  iso,
  readJson,
  removeTree,
  sha256Bytes,
  sha256File,
  treeInventory,
  writeJsonAtomic,
} from './util';

export type Hooks = {
  /** Drill hook: runs after the operation holds the lock, before intake is closed. */
  readonly beforeIntakeClose?: () => Promise<void>;
  /** Records queries and results while every service except the Collector is still running. */
  readonly captureBaseline?: () => Promise<BaselineProbe[]>;
};

export type Context = {
  readonly environment: Environment;
  readonly layout: DataLayout;
  readonly configDir: string;
  readonly runtime: Runtime;
  readonly archive: ArchiveStore;
  readonly archivePrefix: string;
  readonly kmsKeyArn: string | null;
  readonly lock: OperationLock;
  /** Nested operations inherit this owner handle and never release it. */
  readonly inheritedLock?: LockHandle;
  /**
   * Host identity recorded in manifests so the cloud controller can check "same instance, same volumes".
   * Supplied by the caller (EC2 instance and EBS volume IDs); the controller never discovers them itself.
   */
  readonly host?: {
    readonly instanceId: string | null;
    readonly volumes: readonly { readonly id: string; readonly role: string }[];
  };
  readonly state: StateStore;
  readonly clock: Clock;
  readonly exec: Exec;
  readonly pins: Record<string, ImagePin>;
  readonly configRevision: string;
  readonly objects: { readonly loki: ObjectSource; readonly tempo: ObjectSource };
  /**
   * Restore destinations for object stores that are S3 versions rather than copied bytes. Created per restore so
   * the staging prefix is unique to it. Absent in local dev, where objects are copied into the archive.
   */
  readonly objectStages?: Readonly<Record<'loki' | 'tempo', (restoreId: string) => ObjectStage>>;
  readonly hooks: Hooks;
  readonly executionId: string;
  readonly retentionDays: number;
  readonly log: (event: Record<string, unknown>) => void;
};

export const newId = (prefix: string, clock: Clock): string =>
  `${prefix}-${iso(clock.now()).replace(/[-:.]/g, '').slice(0, 15)}Z-${crypto.randomUUID().slice(0, 8)}`;

export const dataDir = (layout: DataLayout, role: DataRole): string => join(layout.data, role);

const STOP_AFTER_COLLECTOR: readonly ServiceName[] = [
  'grafana',
  'alertmanager',
  'loki',
  'prometheus',
];

/** Create the data directory layout. Never overwrites existing state or secrets. */
export async function initDataDir(ctx: Context): Promise<{ created: string[] }> {
  const created: string[] = [];
  const markerPath = join(ctx.layout.root, 'ENVIRONMENT.json');
  const marker = await readJson<{ environment: Environment }>(markerPath);
  if (marker !== undefined && marker.environment !== ctx.environment) {
    throw fail(
      'precondition',
      'wrong_environment',
      'data directory belongs to a different environment',
    );
  }
  if (marker === undefined) {
    await ensureDir(ctx.layout.root);
    await writeJsonAtomic(markerPath, {
      schema: 1,
      environment: ctx.environment,
      created_at: iso(ctx.clock.now()),
    });
  }
  for (const role of DATA_ROLES) {
    const directory = dataDir(ctx.layout, role);
    if (!(await exists(directory))) {
      await ensureDir(directory, 0o750);
      created.push(role);
    }
  }
  for (const directory of [
    join(ctx.layout.objects, 'loki'),
    join(ctx.layout.objects, 'tempo'),
    ctx.layout.targets,
    ctx.layout.secrets,
    ctx.layout.state,
  ]) {
    await ensureDir(directory, 0o750);
  }
  const targets = join(ctx.layout.targets, 'core.yml');
  if (!(await exists(targets))) {
    // Empty file_sd list: no scrape target until the operator adds Core's private /metrics address.
    await Bun.write(targets, '[]\n');
  }
  const token = join(ctx.layout.secrets, 'ingest-token');
  if (!(await exists(token))) {
    await Bun.write(token, `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', ''), {
      mode: 0o644,
    });
  }
  const password = join(ctx.layout.secrets, 'grafana-admin-password');
  if (!(await exists(password))) {
    await Bun.write(password, crypto.randomUUID().replaceAll('-', ''), { mode: 0o644 });
  }
  return { created };
}

async function dataHasState(ctx: Context): Promise<boolean> {
  for (const role of DATA_ROLES) {
    const entries = await treeInventory(dataDir(ctx.layout, role));
    if (entries.length > 0) {
      return true;
    }
  }
  return false;
}

async function startServices(ctx: Context, only?: readonly ServiceName[]): Promise<void> {
  for (const service of only ?? SERVICES) {
    await ctx.runtime.up([service]);
    await waitReady(ctx.runtime, service, ctx.clock);
  }
}

function setService(
  record: OperationRecord,
  ctx: Context,
  name: string,
  state: 'running' | 'stopped',
): void {
  record.services[name] = { state, at: iso(ctx.clock.now()) };
}

export async function refuseConcurrent(
  ctx: Context,
  operationId: string | undefined,
): Promise<EnvState> {
  const env = await ctx.state.loadEnv();
  if (env.in_progress_operation !== null && env.in_progress_operation !== operationId) {
    throw fail(
      'precondition',
      'operation_in_progress',
      `operation ${env.in_progress_operation} is incomplete; resume or recover it first`,
    );
  }
  return env;
}

export type OperationOptions = {
  readonly operationId?: string;
  /** Resume an interrupted operation of the same ID (requires fencing the previous execution). */
  readonly resume?: boolean;
  readonly dryRun?: boolean;
};

/** Acquire (or take over) the lock, run `body`, and release only when the operation is settled. */
export async function withOperation<T>(
  ctx: Context,
  kind: OperationKind,
  options: OperationOptions,
  body: (record: OperationRecord, handle: LockHandle) => Promise<T>,
): Promise<T> {
  const operationId = options.operationId ?? newId(kind === 'restore' ? 'rs' : 'op', ctx.clock);
  const resuming = options.resume === true;
  const inherited = ctx.inheritedLock;
  // A nested operation (inherited handle) verifies the parent's ownership and never acquires or releases it.
  if (inherited !== undefined) {
    await ctx.lock.assertOwned(inherited);
  }
  const handle =
    inherited ??
    (resuming
      ? await ctx.lock.takeover(operationId, ctx.executionId)
      : await ctx.lock.acquire(operationId, ctx.executionId));
  let record: OperationRecord | undefined = resuming
    ? await ctx.state.loadOperation(operationId)
    : undefined;
  if (resuming) {
    if (record === undefined || record.kind !== kind || record.outcome !== 'in_progress') {
      throw fail('precondition', 'cannot_resume', `no resumable ${kind} operation ${operationId}`);
    }
    record.controller = {
      execution_id: handle.executionId,
      fencing_generation: handle.fencingGeneration,
    };
  } else {
    record = ctx.state.newOperation(
      kind,
      operationId,
      handle,
      inherited === undefined
        ? null
        : { operation_id: inherited.operationId, fencing_generation: inherited.fencingGeneration },
    );
  }
  await ctx.state.saveOperation(record);
  ctx.state.guard = () => ctx.lock.assertOwned(handle);
  let settled = false;
  try {
    const result = await body(record, handle);
    settled = true;
    return result;
  } catch (error) {
    // `recoveryRequired` keeps the lock held. A fenced execution must not touch the lock at all: it no longer
    // owns it. Any other settled failure releases it below.
    settled = !(
      error instanceof O11yError &&
      (error.kind === 'recoveryRequired' || (error.kind === 'lock' && error.code === 'fenced'))
    );
    throw error;
  } finally {
    ctx.state.guard = undefined;
    if (settled && inherited === undefined) {
      await ctx.lock.release(handle).catch(() => undefined);
    }
  }
}

/**
 * Restart every service that is not running, in start order with the Collector last, then reopen intake.
 * Returns true only when all services are ready.
 */
export async function recoverRuntime(ctx: Context, record: OperationRecord): Promise<boolean> {
  try {
    const states = await ctx.runtime.status();
    for (const service of SERVICES) {
      const current = states.find((s) => s.name === service);
      if (current?.state !== 'running') {
        await ctx.runtime.up([service]);
      }
      await waitReady(ctx.runtime, service, ctx.clock);
      setService(record, ctx, service, 'running');
    }
    record.recovery = { result: 'restored', at: iso(ctx.clock.now()) };
    return true;
  } catch {
    record.recovery = { result: 'failed', at: iso(ctx.clock.now()) };
    return false;
  }
}

async function settleFailure(
  ctx: Context,
  record: OperationRecord,
  error: unknown,
  stoppedAnything: boolean,
): Promise<never> {
  const original =
    error instanceof O11yError ? error : fail('unexpected', 'operation_failed', String(error));
  if (original.kind === 'lock') {
    // Fenced or lock lost: another controller owns the environment now. Perform no recovery, restart or journal
    // write; the new owner resumes from the shared journal.
    throw original;
  }
  if (!stoppedAnything) {
    record.outcome = 'aborted';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({ in_progress_operation: null });
    throw original;
  }
  const restored = await recoverRuntime(ctx, record);
  if (restored) {
    record.outcome = ctx.inheritedLock === undefined ? 'aborted' : 'rolled_back';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({
      in_progress_operation: null,
      runtime: 'running',
      clean_stop: false,
    });
    throw original;
  }
  record.outcome = 'recovery_required';
  await ctx.state.saveOperation(record);
  await ctx.state.updateEnv({ in_progress_operation: record.operation_id, runtime: 'unknown' });
  throw fail(
    'recoveryRequired',
    'recovery_required',
    `recovery failed after ${original.code}; intake stays closed and the lock stays held (run recover)`,
  );
}

// ---------------------------------------------------------------------------------------------------------
// up / down
// ---------------------------------------------------------------------------------------------------------

export async function up(
  ctx: Context,
  options: OperationOptions = {},
): Promise<{ started: ServiceName[] }> {
  return withOperation(ctx, 'up', options, async (record) => {
    const env = await refuseConcurrent(ctx, undefined);
    await initDataDir(ctx);
    // Starting from existing state is allowed (runtime was removed by down/freeze); a *different* state
    // source or environment is not, and nothing is restored or overwritten implicitly.
    const states = await ctx.runtime.status();
    const running = states.filter((s) => s.state === 'running').map((s) => s.name);
    await runPhase(ctx.state, record, 'start_services', async () => {
      await startServices(
        ctx,
        SERVICES.filter((s) => !running.includes(s)),
      );
    });
    for (const service of SERVICES) {
      setService(record, ctx, service, 'running');
    }
    record.outcome = 'complete';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({
      runtime: 'running',
      clean_stop: false,
      frozen: env.frozen !== null && (await dataHasState(ctx)) ? null : env.frozen,
    });
    return { started: SERVICES.filter((s) => !running.includes(s)) };
  });
}

/** Close intake, bound the Tempo drain, then stop writers in order. Shared by down/backup/freeze. */
async function quiesce(
  ctx: Context,
  record: OperationRecord,
  options: { readonly runBaseline: boolean },
): Promise<{ baseline: BaselineProbe[]; stoppedAnything: () => boolean }> {
  let stopped = false;
  const baselineBox: { value: BaselineProbe[] } = { value: [] };
  await runPhase(ctx.state, record, 'intake_closed', async () => {
    await ctx.hooks.beforeIntakeClose?.();
    const result = await ctx.runtime.stop('otel-collector', 30);
    stopped = true;
    if (!result.clean) {
      throw fail(
        'integrity',
        'collector_unclean_stop',
        'Collector did not stop cleanly; its queue is not trusted',
      );
    }
    record.collector_stopped_at = iso(result.stoppedAt);
    setService(record, ctx, 'otel-collector', 'stopped');
  });
  stopped = true;
  await runPhase(ctx.state, record, 'loki_flush', async () => {
    try {
      await ctx.runtime.flushLoki();
      record.notes['loki_flush'] = 'ok';
    } catch {
      // The WAL and checkpoints are archived either way; record the degraded flush for the manifest.
      record.notes['loki_flush'] = 'failed';
    }
  });
  if (options.runBaseline) {
    await runPhase(ctx.state, record, 'baseline', async () => {
      baselineBox.value = (await ctx.hooks.captureBaseline?.()) ?? [];
      record.notes['baseline'] = JSON.stringify(baselineBox.value);
    });
  }
  await runPhase(ctx.state, record, 'tempo_drain', async () => {
    const drainSeconds = TEMPO_MAX_TRACE_LIVE_SECONDS + TEMPO_FLUSH_CHECK_SECONDS;
    // Conservative last-acceptance time. If it is missing or uncertain, wait the full interval again.
    const base =
      record.collector_stopped_at === null
        ? ctx.clock.now()
        : new Date(record.collector_stopped_at);
    const until = base.getTime() + drainSeconds * 1000;
    const remaining = until - ctx.clock.now().getTime();
    if (remaining > 0) {
      await ctx.clock.sleep(remaining);
    }
    record.notes['tempo_drain_until'] = iso(new Date(until));
    // Let in-flight block completions finish before SIGTERM (bounded; the WAL is archived either way).
    const waitUntil = ctx.clock.now().getTime() + TEMPO_FLUSH_OP_TIMEOUT_SECONDS * 1000;
    for (let idle = 0; idle < 2 && ctx.clock.now().getTime() < waitUntil; ) {
      const queued = await ctx.runtime.tempoCompletionQueue();
      idle = queued === 0 ? idle + 1 : 0;
      if (idle < 2) {
        await ctx.clock.sleep(queued === null ? waitUntil - ctx.clock.now().getTime() : 5000);
      }
    }
    const result = await ctx.runtime.stop('tempo', TEMPO_FLUSH_OP_TIMEOUT_SECONDS);
    record.notes['tempo_deferred'] = String(result.deferred.length);
    if (!result.clean || result.flushErrors.length > 0) {
      throw fail(
        'integrity',
        'tempo_unclean_stop',
        'Tempo did not drain and stop cleanly within flush_op_timeout',
      );
    }
    setService(record, ctx, 'tempo', 'stopped');
  });
  await runPhase(ctx.state, record, 'services_stopped', async () => {
    for (const service of STOP_AFTER_COLLECTOR) {
      const result = await ctx.runtime.stop(service, 120);
      if (!result.clean) {
        throw fail('integrity', 'service_unclean_stop', `${service} did not stop cleanly`);
      }
      setService(record, ctx, service, 'stopped');
    }
  });
  const statuses = await ctx.runtime.status();
  const stillRunning = statuses.filter((s) => s.state === 'running');
  if (stillRunning.length > 0) {
    throw fail('integrity', 'writer_running', 'a writer is still running; refusing to read state');
  }
  return { baseline: baselineBox.value, stoppedAnything: () => stopped };
}

export async function down(
  ctx: Context,
  options: OperationOptions = {},
): Promise<{ outcome: string }> {
  return withOperation(ctx, 'down', options, async (record) => {
    await refuseConcurrent(ctx, record.operation_id);
    const states = await ctx.runtime.status();
    if (states.every((s) => s.state !== 'running')) {
      record.outcome = 'complete';
      await ctx.state.saveOperation(record);
      await ctx.runtime.removeRuntime();
      return { outcome: 'already_stopped' };
    }
    await ctx.state.updateEnv({ in_progress_operation: record.operation_id });
    let stoppedAnything = false;
    try {
      const quiesced = await quiesce(ctx, record, { runBaseline: false });
      stoppedAnything = quiesced.stoppedAnything();
      await runPhase(ctx.state, record, 'runtime_removed', () => ctx.runtime.removeRuntime());
    } catch (error) {
      return settleFailure(
        ctx,
        record,
        error,
        stoppedAnything || record.collector_stopped_at !== null,
      );
    }
    record.outcome = 'complete';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({
      runtime: 'stopped',
      clean_stop: true,
      in_progress_operation: null,
    });
    return { outcome: 'complete' };
  });
}

// ---------------------------------------------------------------------------------------------------------
// backup / freeze
// ---------------------------------------------------------------------------------------------------------

async function roleSourceDir(ctx: Context, role: ArchiveRole): Promise<string> {
  return role === 'config' ? ctx.configDir : dataDir(ctx.layout, role as DataRole);
}

function walFilesFor(role: ArchiveRole, files: readonly { path: string }[]): string[] {
  if (role === 'config') {
    return [];
  }
  const prefixes = WAL_PATHS[role as DataRole];
  return files
    .map((f) => f.path)
    .filter((path) => prefixes.some((p) => p === '.' || path === p || path.startsWith(`${p}/`)));
}

export type CaptureKind = 'backup' | 'freeze';

export async function capture(
  ctx: Context,
  kind: CaptureKind,
  options: OperationOptions = {},
): Promise<Manifest> {
  return withOperation(ctx, kind, options, async (record) => {
    const env = await refuseConcurrent(ctx, record.operation_id);
    if (env.environment !== ctx.environment) {
      throw fail('precondition', 'wrong_environment', 'state belongs to a different environment');
    }
    const initial = await ctx.runtime.status();
    const running = initial.filter((s) => s.state === 'running');
    const allStopped = running.length === 0;
    // A stopped stack is trusted when either a verified clean stop is on record, or this very operation is being
    // resumed and its own journal proves every service was stopped cleanly (`services_stopped` done). A crash
    // between that phase and the end leaves `clean_stop` unset, and resume exists for exactly that case. A writer
    // that ran in between is still caught: the inventory phase re-runs on resume and fails closed with
    // `source_changed` when any stopped-state file differs from the digest recorded right after the clean stop.
    const journalProvesCleanStop =
      options.resume === true &&
      record.phases['services_stopped']?.state === 'done' &&
      SERVICES.every((service) => record.services[service]?.state === 'stopped');
    if (allStopped && !journalProvesCleanStop && !(env.clean_stop && env.runtime !== 'running')) {
      throw fail(
        'precondition',
        'stopped_state_untrusted',
        'services are stopped but no verified clean stop is on record; start the stack and retry',
      );
    }
    if (!allStopped && running.length !== SERVICES.length && options.resume !== true) {
      throw fail(
        'precondition',
        'partial_runtime',
        'only part of the stack is running; refusing to capture',
      );
    }
    if (options.resume === true) {
      // Prior writers must still be stopped: a restarted writer invalidates the half-finished capture.
      for (const [name, svc] of Object.entries(record.services)) {
        if (svc.state === 'stopped' && running.some((s) => s.name === name)) {
          await settleFailure(
            ctx,
            record,
            fail(
              'integrity',
              'writer_restarted',
              `${name} restarted during an interrupted capture`,
            ),
            true,
          );
        }
      }
    }
    await ctx.state.updateEnv({ in_progress_operation: record.operation_id });
    record.backup_id ??= newId('bk', ctx.clock);
    let stoppedAnything =
      !allStopped && Object.values(record.services).some((s) => s.state === 'stopped');
    try {
      let baseline: BaselineProbe[] = [];
      if (!allStopped) {
        const quiesced = await quiesce(ctx, record, { runBaseline: true });
        stoppedAnything = quiesced.stoppedAnything();
        baseline = quiesced.baseline;
      } else {
        record.collector_stopped_at ??= env.updated_at;
        record.notes['tempo_drain_until'] ??= record.collector_stopped_at;
      }
      if (baseline.length === 0 && record.notes['baseline'] !== undefined) {
        baseline = JSON.parse(record.notes['baseline']) as BaselineProbe[];
      }
      const manifest = await buildAndPublish(ctx, record, kind, baseline);
      if (kind === 'backup') {
        await runPhase(ctx.state, record, 'restart_services', async () => {
          if (!(await recoverRuntime(ctx, record))) {
            throw fail('unexpected', 'restart_failed', 'services did not return after backup');
          }
        });
        await ctx.state.updateEnv({
          runtime: 'running',
          clean_stop: false,
          in_progress_operation: null,
          last_backup: { backup_id: manifest.backup_id, at: manifest.completed_at, kind },
        });
      } else {
        await runPhase(ctx.state, record, 'runtime_removed', () => ctx.runtime.removeRuntime());
        await ctx.state.updateEnv({
          runtime: 'frozen',
          clean_stop: true,
          in_progress_operation: null,
          frozen: { operation_id: record.operation_id, backup_id: manifest.backup_id },
          last_backup: { backup_id: manifest.backup_id, at: manifest.completed_at, kind },
        });
      }
      record.outcome = 'complete';
      await ctx.state.saveOperation(record);
      return manifest;
    } catch (error) {
      return settleFailure(
        ctx,
        record,
        error,
        stoppedAnything || record.collector_stopped_at !== null,
      );
    }
  });
}

async function buildAndPublish(
  ctx: Context,
  record: OperationRecord,
  kind: CaptureKind,
  baseline: BaselineProbe[],
): Promise<Manifest> {
  const operationId = record.operation_id;
  const work = join(ctx.layout.work, operationId);
  await ensureDir(work);
  const upload = {
    store: ctx.archive,
    prefix: ctx.archivePrefix,
    environment: ctx.environment,
    operationId,
    record,
    scratch: join(work, 'verify'),
    save: () => ctx.state.saveOperation(record),
  };

  // Inventory the stopped files. On resume the recorded source digest must still match: a changed source
  // means a writer ran, and the capture fails closed instead of archiving a mixed state.
  const inventories = new Map<ArchiveRole, Awaited<ReturnType<typeof treeInventory>>>();
  await runPhase(
    ctx.state,
    record,
    'inventory',
    async () => {
      for (const role of ARCHIVE_ROLES) {
        const files = await treeInventory(await roleSourceDir(ctx, role));
        inventories.set(role, files);
        const digest = sha256Bytes(files.map((f) => `${f.path}:${f.sha256}`).join('\n'));
        const recorded = record.notes[`source:${role}`];
        if (recorded !== undefined && recorded !== digest) {
          throw fail(
            'integrity',
            'source_changed',
            `${role} state changed since the capture began`,
          );
        }
        record.notes[`source:${role}`] = digest;
      }
    },
    { always: true },
  );

  const components = new Map<ArchiveRole, ComponentRecord>();
  const assets: ArchiveAsset[] = [];
  await runPhase(ctx.state, record, 'archive', async () => {
    for (const role of ARCHIVE_ROLES) {
      const file = join(work, `${role}.tar.gz`);
      await createArchive(ctx.exec, await roleSourceDir(ctx, role), file);
      const asset = await putAsset(upload, `${role}.tar.gz`, file);
      const files = inventories.get(role) ?? [];
      components.set(role, {
        archive: asset,
        files,
        wal_files: walFilesFor(role, files),
        health: { stopped_cleanly: true, detail: 'stopped-service copy' },
      });
      assets.push(asset);
      await removeTree(file);
    }
    record.notes['components'] = JSON.stringify(Object.fromEntries(components));
  });
  if (components.size === 0 && record.notes['components'] !== undefined) {
    for (const [role, value] of Object.entries(
      JSON.parse(record.notes['components']) as Record<string, ComponentRecord>,
    )) {
      components.set(role as ArchiveRole, value);
      assets.push(value.archive);
    }
  }

  const objectRecords: Manifest['object_inventories'][number][] = [];
  await runPhase(ctx.state, record, 'object_inventory', async () => {
    for (const store of ['loki', 'tempo'] as const) {
      const source = ctx.objects[store];
      const entries: ObjectEntry[] = await source.listCurrent(
        source.needsCopy ? undefined : await knownObjectHashes(ctx, store),
      );
      if (source.needsCopy) {
        for (const entry of entries) {
          if (entry.kind !== 'object') {
            continue;
          }
          const temporary = join(work, `object-${entry.sha256}`);
          await source.readTo(entry, temporary);
          if ((await sha256File(temporary)) !== entry.sha256) {
            throw fail('integrity', 'object_changed', `object changed while inventorying ${store}`);
          }
          const asset = await putObjectAsset(ctx, upload, entry.sha256, temporary);
          assets.push(asset);
          await removeTree(temporary);
        }
      }
      const inventoryFile = join(work, `object-inventory-${store}.json`);
      // Pinned (not copied) inventories carry their source so restore can refuse a foreign bucket or environment.
      const sourceField = source.needsCopy ? {} : { source: source.description };
      await Bun.write(
        inventoryFile,
        `${JSON.stringify({ store, ...sourceField, entries }, null, 2)}\n`,
      );
      const asset = await putAsset(upload, `object-inventory-${store}.json`, inventoryFile);
      assets.push(asset);
      objectRecords.push({
        store,
        inventory: asset,
        entry_count: entries.length,
        copied_objects: source.needsCopy,
      });
    }
    record.notes['object_records'] = JSON.stringify(objectRecords);
    record.notes['object_assets'] = JSON.stringify(
      assets.filter((a) => a.key.includes('/objects/')),
    );
  });
  if (objectRecords.length === 0 && record.notes['object_records'] !== undefined) {
    objectRecords.push(...(JSON.parse(record.notes['object_records']) as typeof objectRecords));
    for (const rec of objectRecords) {
      assets.push(rec.inventory);
    }
    assets.push(...(JSON.parse(record.notes['object_assets'] ?? '[]') as ArchiveAsset[]));
  }

  await runPhase(
    ctx.state,
    record,
    'verify_assets',
    () => verifyAssets(ctx.archive, assets, upload.scratch),
    {
      always: true,
    },
  );

  const backupId = record.backup_id ?? newId('bk', ctx.clock);
  const key = manifestKey(ctx.archivePrefix, ctx.environment, backupId);
  const created = iso(ctx.clock.now());
  const drainUntil = record.notes['tempo_drain_until'] ?? created;
  const body: ManifestBody = {
    manifest_version: MANIFEST_VERSION,
    environment: ctx.environment,
    backup_id: backupId,
    operation_id: operationId,
    kind,
    created_at: record.created_at,
    completed_at: created,
    expires_at: iso(new Date(ctx.clock.now().getTime() + ctx.retentionDays * 86_400_000)),
    host: {
      instance_id: ctx.host?.instanceId ?? null,
      volumes: ctx.host?.volumes ?? [],
    },
    software: {
      schema_version: 1,
      images: Object.fromEntries(
        Object.entries(ctx.pins).map(([name, pin]) => [name, { ref: pin.ref, digest: pin.digest }]),
      ),
      config_revision: ctx.configRevision,
    },
    consistency: {
      method: 'stopped-service-copy',
      collector_stopped_at: record.collector_stopped_at ?? created,
      tempo_drain_until: drainUntil,
      tempo_drain_seconds: TEMPO_MAX_TRACE_LIVE_SECONDS + TEMPO_FLUSH_CHECK_SECONDS,
      loki_flush: record.notes['loki_flush'] === 'ok' ? 'ok' : 'failed',
      tempo_deferred_block_completions: Number.parseInt(record.notes['tempo_deferred'] ?? '0', 10),
      telemetry_gap: { from: record.collector_stopped_at ?? created, to: null },
    },
    components: Object.fromEntries(
      ARCHIVE_ROLES.map((role) => [role, components.get(role) as ComponentRecord]),
    ) as Record<ArchiveRole, ComponentRecord>,
    object_inventories: objectRecords,
    storage: { archive: ctx.archive.description, kms_key_arn: ctx.kmsKeyArn },
    baseline,
    completion: { state: 'complete', verified_at: created, all_assets_verified: true },
  };
  let manifest: Manifest = sealManifest(body);
  await runPhase(ctx.state, record, 'manifest', async () => {
    const existing = await ctx.archive.head(key);
    if (existing !== undefined) {
      // Resume after the upload finished but the journal write did not: adopt only the exact manifest.
      const bytes = await ctx.archive.getBytes(key, existing.versionId);
      const adopted = parseManifest(new TextDecoder().decode(bytes));
      if (adopted.operation_id !== operationId) {
        throw fail(
          'integrity',
          'manifest_conflict',
          'a different operation owns this manifest key',
        );
      }
      manifest = adopted;
      record.manifest_version_id = existing.versionId;
    } else {
      const text = `${JSON.stringify(manifest, null, 2)}\n`;
      const stored = await ctx.archive.putBytes(key, new TextEncoder().encode(text), {
        sha256: sha256Bytes(text),
        metadata: { operation: operationId, kind: 'manifest' },
      });
      record.manifest_version_id = stored.versionId;
    }
    record.manifest_key = key;
    // Read back the published manifest: only a manifest that re-parses and re-verifies is a recovery point.
    const readBack = parseManifest(
      new TextDecoder().decode(await ctx.archive.getBytes(key, record.manifest_version_id)),
    );
    await verifyAssets(
      ctx.archive,
      [
        ...ARCHIVE_ROLES.map((role) => readBack.components[role].archive),
        ...readBack.object_inventories.map((o) => o.inventory),
      ],
      upload.scratch,
    );
    manifest = readBack;
  });
  await removeTree(work);
  return manifest;
}

async function putObjectAsset(
  ctx: Context,
  upload: Parameters<typeof putAsset>[0],
  sha256: string,
  file: string,
): Promise<ArchiveAsset> {
  // Content-addressed and shared between backups: identical bytes reuse the same verified object.
  const key = `${ctx.archivePrefix}/${ctx.environment}/objects/${sha256}`;
  const existing = await ctx.archive.head(key);
  if (existing !== undefined) {
    if (existing.sha256 === sha256) {
      return { key, version_id: existing.versionId, size: existing.size, sha256 };
    }
    throw fail(
      'integrity',
      'object_conflict',
      'content-addressed object key holds different content',
    );
  }
  const stored = await ctx.archive.putFile(key, file, {
    sha256,
    metadata: { kind: 'object-copy' },
  });
  void upload;
  return { key, version_id: stored.versionId, size: stored.size, sha256 };
}

// ---------------------------------------------------------------------------------------------------------
// recover / status
// ---------------------------------------------------------------------------------------------------------

export async function recover(
  ctx: Context,
  options: { readonly operationId?: string },
): Promise<{ result: string }> {
  const env = await ctx.state.loadEnv();
  const target = options.operationId ?? env.in_progress_operation;
  if (target === null || target === undefined) {
    return { result: 'nothing_to_recover' };
  }
  const operation = await ctx.state.loadOperation(target);
  if (operation === undefined) {
    throw fail('precondition', 'unknown_operation', `no record of operation ${target}`);
  }
  const handle = await ctx.lock.takeover(target, ctx.executionId);
  const record = operation;
  record.controller = {
    execution_id: handle.executionId,
    fencing_generation: handle.fencingGeneration,
  };
  try {
    const restored = await recoverRuntime(ctx, record);
    if (!restored) {
      record.outcome = 'recovery_required';
      await ctx.state.saveOperation(record);
      throw fail(
        'recoveryRequired',
        'recovery_required',
        'recovery did not restore a healthy runtime; lock kept',
      );
    }
    record.outcome = record.parent === null ? 'aborted' : 'rolled_back';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({
      in_progress_operation: null,
      runtime: 'running',
      clean_stop: false,
    });
    await ctx.lock.release(handle);
    return { result: 'restored' };
  } catch (error) {
    if (!(error instanceof O11yError && error.kind === 'recoveryRequired')) {
      await ctx.lock.release(handle).catch(() => undefined);
    }
    throw error;
  }
}

export type StatusReport = {
  readonly environment: Environment;
  readonly runtime: EnvState['runtime'];
  readonly services: { name: string; state: string }[];
  readonly in_progress_operation: string | null;
  readonly lock: { operation_id: string; fencing_generation: number } | null;
  readonly last_backup: EnvState['last_backup'];
  readonly last_backup_age_seconds: number | null;
  readonly frozen: EnvState['frozen'];
  readonly data_bytes: Record<string, number>;
  readonly archive: string;
  readonly continuing_costs: string[];
};

/** Read-only: never takes the lock, so it stays available during a mutation. */
export async function status(ctx: Context): Promise<StatusReport> {
  const env = await ctx.state.loadEnv();
  const lock = await ctx.lock.read();
  const services = (await ctx.runtime.status()).map((s) => ({ name: s.name, state: s.state }));
  const bytes: Record<string, number> = {};
  for (const role of DATA_ROLES) {
    bytes[role] = (await treeInventory(dataDir(ctx.layout, role))).reduce(
      (sum, f) => sum + f.size,
      0,
    );
  }
  const age =
    env.last_backup === null
      ? null
      : Math.round((ctx.clock.now().getTime() - new Date(env.last_backup.at).getTime()) / 1000);
  return {
    environment: ctx.environment,
    runtime: env.runtime,
    services,
    in_progress_operation: env.in_progress_operation,
    lock:
      lock === undefined
        ? null
        : { operation_id: lock.operation_id, fencing_generation: lock.fencing_generation },
    last_backup: env.last_backup,
    last_backup_age_seconds: age,
    frozen: env.frozen,
    data_bytes: bytes,
    archive: ctx.archive.description,
    continuing_costs:
      ctx.environment === 'prod'
        ? [
            'EBS volumes and snapshots',
            'S3 archive and retained object versions',
            'KMS keys',
            'S3 requests',
          ]
        : ['local disk only'],
  };
}
