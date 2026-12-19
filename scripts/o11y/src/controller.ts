import { join } from 'node:path';
import { verifyAssets } from './archive';
import { fail, O11yError } from './errors';
import {
  ARCHIVE_ROLES,
  type ArchiveAsset,
  DATA_ROLES,
  type Manifest,
  type ObjectEntry,
} from './manifest';
import { type Context, capture, dataDir } from './ops';
import { loadManifest } from './restore';
import { type LockHandle, NestedOwnerLock } from './state';
import { removeTree, treeInventory } from './util';

/**
 * The controller surface FK-003A calls (infrastructure/opentofu/docs/interfaces.md, "O11y controller contract"):
 *
 *   scripts/o11y/controller inspect          --env <env> --json
 *   scripts/o11y/controller freeze           --env <env> --operation-id <id> --execution-id <id>
 *                                            --fencing-generation <n> --json
 *   scripts/o11y/controller verify-manifest  --env <env> --manifest-id <id> --json
 *
 * The JSON shapes below are FK-003A's `O11yObservation` / `O11yManifest` (scripts/cloud/src/ports.ts) exactly.
 * This module never reads or writes the cloud lock itself: `freeze` is a *nested* operation that verifies the
 * Cloud-owned handle before every phase and can never acquire, take over or release it.
 */

export type ControllerManifest = {
  readonly id: string;
  readonly operationId: string;
  readonly instanceId: string;
  readonly volumeIds: readonly string[];
  readonly complete: boolean;
  readonly verified: boolean;
};

export type ControllerObservation = {
  readonly host: 'absent' | 'stopped' | 'running';
  readonly instanceId: string | null;
  readonly volumeIds: readonly string[];
  readonly dataVolumeState: 'empty' | 'initialized' | 'unknown';
  readonly telemetryObjects: number;
  readonly manifests: readonly ControllerManifest[];
  readonly inProgressFreeze: {
    readonly operationId: string;
    readonly parentOperationId: string | null;
  } | null;
  readonly startedSinceLatestManifest: boolean;
};

/** Manifest as seen by FK-003A. `verified` here means: sealed digest valid, environment matches, complete. */
export function toControllerManifest(manifest: Manifest): ControllerManifest {
  return {
    id: manifest.backup_id,
    operationId: manifest.operation_id,
    instanceId: manifest.host.instance_id ?? '',
    volumeIds: manifest.host.volumes.map((v) => v.id),
    complete: manifest.completion.state === 'complete',
    verified: true,
  };
}

async function listManifests(ctx: Context): Promise<ControllerManifest[]> {
  const prefix = `${ctx.archivePrefix}/${ctx.environment}/manifests/`;
  const keys = (await ctx.archive.list(prefix)).filter((key) => key.endsWith('.json'));
  const result: ControllerManifest[] = [];
  for (const key of keys) {
    const id = key.slice(prefix.length, -'.json'.length);
    try {
      const { manifest } = await loadManifest(ctx, id);
      if (manifest.environment !== ctx.environment) {
        throw fail('integrity', 'wrong_environment', 'manifest belongs to another environment');
      }
      result.push(toControllerManifest(manifest));
    } catch {
      // An unreadable or foreign manifest is reported but never counts as complete or verified.
      result.push({
        id,
        operationId: '',
        instanceId: '',
        volumeIds: [],
        complete: false,
        verified: false,
      });
    }
  }
  return result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Read-only. Takes no lock and performs no side effect. */
export async function inspect(ctx: Context): Promise<ControllerObservation> {
  const env = await ctx.state.loadEnv();
  const services = await ctx.runtime.status();
  const anyRunning = services.some((s) => s.state === 'running');
  let hasState = false;
  for (const role of DATA_ROLES) {
    if ((await treeInventory(dataDir(ctx.layout, role))).length > 0) {
      hasState = true;
      break;
    }
  }
  const objects =
    (await ctx.objects.loki.listCurrent()).length + (await ctx.objects.tempo.listCurrent()).length;
  const manifests = await listManifests(ctx);

  const operations = await ctx.state.listOperations();
  const openFreeze = operations
    .filter(
      (o) =>
        o.kind === 'freeze' && (o.outcome === 'in_progress' || o.outcome === 'recovery_required'),
    )
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];

  // The frozen marker is cleared by `up`/`cutover`; any running service or a different frozen backup means the
  // host has started (or restored) since the newest manifest, so that manifest cannot be adopted as "as frozen".
  const latest = manifests.filter((m) => m.complete && m.verified).at(-1);
  const startedSinceLatestManifest =
    latest === undefined || anyRunning || env.frozen === null || env.frozen.backup_id !== latest.id;

  return {
    host: anyRunning ? 'running' : hasState || objects > 0 ? 'stopped' : 'absent',
    instanceId: ctx.host?.instanceId ?? null,
    volumeIds: (ctx.host?.volumes ?? []).map((v) => v.id),
    dataVolumeState: hasState || objects > 0 ? 'initialized' : 'empty',
    telemetryObjects: objects,
    manifests,
    inProgressFreeze:
      openFreeze === undefined
        ? null
        : {
            operationId: openFreeze.operation_id,
            parentOperationId: openFreeze.parent?.operation_id ?? null,
          },
    startedSinceLatestManifest,
  };
}

/** Deterministic child operation per Cloud operation: a retry resumes it, a settled attempt starts attempt N+1. */
export async function freezeOperationFor(
  ctx: Context,
  parentOperationId: string,
): Promise<{ operationId: string; resume: boolean; done: Manifest | undefined }> {
  const base = `freeze-${parentOperationId}`;
  const records = (await ctx.state.listOperations())
    .filter(
      (o) =>
        o.kind === 'freeze' && (o.operation_id === base || o.operation_id.startsWith(`${base}.a`)),
    )
    .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  const last = records.at(-1);
  if (last === undefined) {
    return { operationId: base, resume: false, done: undefined };
  }
  if (last.outcome === 'complete' && last.backup_id !== null) {
    const { manifest } = await loadManifest(ctx, last.backup_id);
    return { operationId: last.operation_id, resume: false, done: manifest };
  }
  if (last.outcome === 'in_progress') {
    return { operationId: last.operation_id, resume: true, done: undefined };
  }
  return { operationId: `${base}.a${records.length + 1}`, resume: false, done: undefined };
}

/**
 * Nested freeze for FK-003A. `owner` is the Cloud-owned lock handle (operation, execution, fencing generation).
 * Idempotent: a completed freeze for this Cloud operation is returned again, an interrupted one is resumed.
 * Returns only after a verified manifest exists and the runtime has been removed.
 */
export async function freeze(ctx: Context, owner: LockHandle): Promise<ControllerManifest> {
  const nested: Context = {
    ...ctx,
    lock: new NestedOwnerLock(ctx.lock),
    inheritedLock: owner,
  };
  // The parent must still own the lock before we read or change anything.
  await nested.lock.assertOwned(owner);
  const plan = await freezeOperationFor(nested, owner.operationId);
  if (plan.done !== undefined) {
    return toControllerManifest(plan.done);
  }
  const manifest = await capture(nested, 'freeze', {
    operationId: plan.operationId,
    resume: plan.resume,
  });
  return toControllerManifest(manifest);
}

function manifestAssets(manifest: Manifest): ArchiveAsset[] {
  return [
    ...ARCHIVE_ROLES.map((role) => manifest.components[role].archive),
    ...manifest.object_inventories.map((o) => o.inventory),
  ];
}

export type VerifyResult = { readonly verified: boolean; readonly reason: string };

/**
 * Re-verify a published manifest end to end without restoring: sealed digest, environment, every archive asset
 * and object-inventory asset re-downloaded and re-hashed, and every copied object present with the recorded
 * checksum. Read-only against the archive; never takes the lock.
 */
export async function verifyManifest(ctx: Context, manifestId: string): Promise<VerifyResult> {
  const scratch = join(ctx.layout.work, `verify-${crypto.randomUUID()}`);
  try {
    const { manifest } = await loadManifest(ctx, manifestId);
    if (manifest.environment !== ctx.environment) {
      return { verified: false, reason: 'wrong_environment' };
    }
    if (manifest.completion.state !== 'complete') {
      return { verified: false, reason: 'incomplete' };
    }
    await verifyAssets(ctx.archive, manifestAssets(manifest), scratch);
    for (const record of manifest.object_inventories) {
      if (!record.copied_objects) {
        continue;
      }
      const file = join(scratch, `inventory-${record.store}.json`);
      await ctx.archive.getToFile(record.inventory.key, record.inventory.version_id, file);
      const parsed = JSON.parse(await Bun.file(file).text()) as { entries: ObjectEntry[] };
      const copies: ArchiveAsset[] = [];
      for (const entry of parsed.entries) {
        if (entry.kind !== 'object') {
          continue;
        }
        const key = `${ctx.archivePrefix}/${ctx.environment}/objects/${entry.sha256}`;
        const head = await ctx.archive.head(key);
        if (head === undefined) {
          return { verified: false, reason: 'object_missing' };
        }
        copies.push({ key, version_id: head.versionId, size: entry.size, sha256: entry.sha256 });
      }
      await verifyAssets(ctx.archive, copies, scratch);
    }
    return { verified: true, reason: 'ok' };
  } catch (error) {
    if (error instanceof O11yError && error.kind === 'integrity') {
      return { verified: false, reason: error.code };
    }
    throw error;
  } finally {
    await removeTree(scratch);
  }
}
