import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Manifest, manifestKey, type ObjectEntry, parseManifest } from './manifest';
import type { ArchiveStore } from './store';
import { removeTree, sha256File } from './util';

type Source = {
  readonly archive: ArchiveStore;
  readonly archivePrefix: string;
  readonly environment: 'dev' | 'prod';
  readonly state: { loadEnv(): Promise<{ last_backup: { backup_id: string } | null }> };
};

/**
 * SHA-256 values already verified for exact (key, version) pairs of an S3-resident object store, taken from the
 * previous published backup's inventory. S3 versions are immutable, so reusing them is sound, and it turns a backup
 * of a large, mostly unchanged store from "download everything" into "download what is new".
 *
 * Only trusted material is used: the previous manifest must parse and be sealed, belong to this environment, and the
 * inventory asset must re-hash to the digest the manifest records. Any problem means "nothing is known" and the
 * caller hashes every version itself. This never weakens verification, it only skips redundant reads.
 */
export async function knownObjectHashes(
  ctx: Source,
  store: 'loki' | 'tempo',
): Promise<Map<string, string>> {
  const known = new Map<string, string>();
  const scratch = await mkdtemp(join(tmpdir(), 'o11y-known-'));
  try {
    const last = (await ctx.state.loadEnv()).last_backup;
    if (last === null) {
      return known;
    }
    const key = manifestKey(ctx.archivePrefix, ctx.environment, last.backup_id);
    const versions = await ctx.archive.versions(key);
    const head = await ctx.archive.head(key);
    if (head === undefined || versions.length !== 1 || versions[0] !== head.versionId) {
      return known;
    }
    const manifest: Manifest = parseManifest(
      new TextDecoder().decode(await ctx.archive.getBytes(key, head.versionId)),
    );
    if (manifest.environment !== ctx.environment) {
      return known;
    }
    const record = manifest.object_inventories.find((o) => o.store === store);
    if (record === undefined || record.copied_objects) {
      return known;
    }
    const file = join(scratch, 'inventory.json');
    await ctx.archive.getToFile(record.inventory.key, record.inventory.version_id, file);
    if ((await sha256File(file)) !== record.inventory.sha256) {
      return known;
    }
    const parsed = JSON.parse(await Bun.file(file).text()) as { entries: ObjectEntry[] };
    for (const entry of parsed.entries) {
      if (entry.kind === 'object') {
        known.set(`${entry.key}@${entry.version_id}`, entry.sha256);
      }
    }
    return known;
  } catch {
    return new Map();
  } finally {
    await removeTree(scratch);
  }
}
