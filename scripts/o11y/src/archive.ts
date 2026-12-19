import { join } from 'node:path';
import { fail } from './errors';
import { type ArchiveAsset, assetKey, type Environment } from './manifest';
import type { OperationRecord } from './state';
import { type ArchiveStore, verifyObject } from './store';
import { type Exec, ensureDir, removeTree, sha256File } from './util';

/** tar+gzip a stopped data directory. File modes and timestamps are kept; ownership is not. */
export async function createArchive(
  exec: Exec,
  sourceDir: string,
  destination: string,
): Promise<void> {
  await ensureDir(join(destination, '..'));
  const result = await exec([
    'tar',
    '--sort=name',
    '--numeric-owner',
    '--owner=0',
    '--group=0',
    '-C',
    sourceDir,
    '-czf',
    destination,
    '.',
  ]);
  if (result.code !== 0) {
    throw fail(
      'unexpected',
      'archive_failed',
      `could not archive ${sourceDir}: ${result.stderr.slice(-200)}`,
    );
  }
}

/** Extract into a new directory. The caller guarantees the directory is empty. */
export async function extractArchive(
  exec: Exec,
  archive: string,
  destination: string,
): Promise<void> {
  await ensureDir(destination);
  const result = await exec([
    'tar',
    '--no-same-owner',
    '--no-same-permissions',
    '-xzf',
    archive,
    '-C',
    destination,
  ]);
  if (result.code !== 0) {
    await removeTree(destination);
    throw fail(
      'integrity',
      'extract_failed',
      `archive could not be extracted: ${result.stderr.slice(-200)}`,
    );
  }
}

export type UploadContext = {
  readonly store: ArchiveStore;
  readonly prefix: string;
  readonly environment: Environment;
  readonly operationId: string;
  readonly record: OperationRecord;
  readonly scratch: string;
  /** Persist journal changes (attempt counters) immediately. */
  readonly save: () => Promise<void>;
};

/**
 * Idempotent, resumable upload to a deterministic operation-scoped, checksum-addressed key.
 * - Existing object with matching checksum and operation metadata whose bytes re-hash correctly is adopted.
 * - Any other object at the key is never adopted or overwritten: the attempt counter advances and a fresh
 *   checksum-addressed key is used (the caller has already re-verified that the local source is unchanged).
 */
export async function putAsset(
  context: UploadContext,
  name: string,
  file: string,
  sha256?: string,
): Promise<ArchiveAsset> {
  const digest = sha256 ?? (await sha256File(file));
  let attempt = context.record.attempts[name] ?? 1;
  for (;;) {
    const key = assetKey(
      context.prefix,
      context.environment,
      context.operationId,
      name,
      digest,
      attempt,
    );
    const existing = await context.store.head(key);
    if (existing === undefined) {
      await context.store.abortIncomplete(key);
      const stored = await context.store.putFile(key, file, {
        sha256: digest,
        metadata: { operation: context.operationId, role: name },
      });
      context.record.attempts[name] = attempt;
      await context.save();
      return { key, version_id: stored.versionId, size: stored.size, sha256: digest };
    }
    const matches =
      existing.sha256 === digest &&
      existing.metadata['operation'] === context.operationId &&
      (await verifyObject(context.store, existing, context.scratch));
    if (matches) {
      context.record.attempts[name] = attempt;
      await context.save();
      return { key, version_id: existing.versionId, size: existing.size, sha256: digest };
    }
    attempt += 1;
    context.record.attempts[name] = attempt;
    await context.save();
    if (attempt > 5) {
      throw fail(
        'integrity',
        'upload_mismatch',
        `archive asset ${name} could not be stored consistently`,
      );
    }
  }
}

/** Re-download and re-hash every asset. A checksum on record is only a claim until the bytes agree. */
export async function verifyAssets(
  store: ArchiveStore,
  assets: readonly ArchiveAsset[],
  scratch: string,
): Promise<void> {
  for (const asset of assets) {
    const ok = await verifyObject(
      store,
      {
        key: asset.key,
        versionId: asset.version_id,
        size: asset.size,
        sha256: asset.sha256,
        metadata: {},
      },
      scratch,
    );
    if (!ok) {
      throw fail('integrity', 'asset_checksum', `archive asset failed verification: ${asset.key}`);
    }
  }
}
