import { fail } from './errors';
import { ARCHIVE_ROLES, type Manifest, parseManifest } from './manifest';
import { type Context, withOperation } from './ops';

export type RetentionDecision = {
  readonly backup_id: string;
  readonly action: 'keep' | 'retire';
  readonly reason: string;
};

const dayKey = (d: Date): string => d.toISOString().slice(0, 10);
const monthKey = (d: Date): string => d.toISOString().slice(0, 7);
function weekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNumber = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - dayNumber + 3);
  const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const week =
    1 +
    Math.round(
      ((t.getTime() - firstThursday.getTime()) / 86_400_000 -
        3 +
        ((firstThursday.getUTCDay() + 6) % 7)) /
        7,
    );
  return `${t.getUTCFullYear()}-W${week}`;
}

/**
 * Pure policy: keep 7 daily, 4 weekly and 3 rolling calendar-month checkpoints (newest per bucket) and ALWAYS
 * the newest verified manifest (last known good). Expiry only makes an older manifest *eligible*; it is never
 * retired without a newer verified successor.
 */
export function planRetention(manifests: readonly Manifest[], now: Date): RetentionDecision[] {
  const sorted = [...manifests].sort((a, b) => (a.completed_at < b.completed_at ? 1 : -1));
  const keep = new Map<string, string>();
  if (sorted[0] !== undefined) {
    keep.set(sorted[0].backup_id, 'last known good');
  }
  const bucket = (limit: number, keyOf: (d: Date) => string, label: string): void => {
    const seen = new Set<string>();
    for (const manifest of sorted) {
      const key = keyOf(new Date(manifest.completed_at));
      if (!seen.has(key) && seen.size < limit) {
        seen.add(key);
        if (!keep.has(manifest.backup_id)) {
          keep.set(manifest.backup_id, label);
        }
      }
    }
  };
  bucket(7, dayKey, 'daily');
  bucket(4, weekKey, 'weekly');
  bucket(3, monthKey, 'monthly');
  return sorted.map((manifest) => {
    const reason = keep.get(manifest.backup_id);
    if (reason !== undefined) {
      return { backup_id: manifest.backup_id, action: 'keep', reason };
    }
    if (new Date(manifest.expires_at).getTime() > now.getTime()) {
      return { backup_id: manifest.backup_id, action: 'keep', reason: 'not yet expired' };
    }
    return {
      backup_id: manifest.backup_id,
      action: 'retire',
      reason: 'expired with verified successor',
    };
  });
}

/**
 * Lock-holding retention controller. It runs under the shared mutation lock, so it cannot race a backup's
 * inventory-to-manifest window. Assets still referenced by a retained manifest (shared object copies) are kept.
 */
export async function retire(
  ctx: Context,
  options: { readonly dryRun: boolean },
): Promise<RetentionDecision[]> {
  return withOperation(ctx, 'backup', {}, async (record) => {
    const prefix = `${ctx.archivePrefix}/${ctx.environment}/manifests/`;
    const manifests: { manifest: Manifest; key: string; versionId: string }[] = [];
    for (const key of await ctx.archive.list(prefix)) {
      const head = await ctx.archive.head(key);
      if (head === undefined) {
        continue;
      }
      try {
        manifests.push({
          manifest: parseManifest(
            new TextDecoder().decode(await ctx.archive.getBytes(key, head.versionId)),
          ),
          key,
          versionId: head.versionId,
        });
      } catch {
        // A corrupt manifest is never counted as a recovery point and never deleted automatically.
      }
    }
    const decisions = planRetention(
      manifests.map((m) => m.manifest),
      ctx.clock.now(),
    );
    const retiring = new Set(
      decisions.filter((d) => d.action === 'retire').map((d) => d.backup_id),
    );
    if (options.dryRun || retiring.size === 0) {
      record.outcome = 'complete';
      await ctx.state.saveOperation(record);
      return decisions;
    }
    const kept = manifests.filter((m) => !retiring.has(m.manifest.backup_id));
    if (kept.length === 0) {
      throw fail(
        'precondition',
        'would_delete_last_known_good',
        'refusing to remove every recovery point',
      );
    }
    const referenced = new Set<string>();
    for (const { manifest } of kept) {
      for (const role of ARCHIVE_ROLES) {
        referenced.add(manifest.components[role].archive.key);
      }
      for (const inventory of manifest.object_inventories) {
        referenced.add(inventory.inventory.key);
      }
    }
    for (const { manifest, key, versionId } of manifests.filter((m) =>
      retiring.has(m.manifest.backup_id),
    )) {
      for (const role of ARCHIVE_ROLES) {
        const asset = manifest.components[role].archive;
        if (!referenced.has(asset.key)) {
          await ctx.archive.deleteVersion(asset.key, asset.version_id);
        }
      }
      for (const inventory of manifest.object_inventories) {
        if (!referenced.has(inventory.inventory.key)) {
          await ctx.archive.deleteVersion(inventory.inventory.key, inventory.inventory.version_id);
        }
      }
      // The manifest goes last: until then the checkpoint is still restorable.
      await ctx.archive.deleteVersion(key, versionId);
    }
    record.outcome = 'complete';
    await ctx.state.saveOperation(record);
    return decisions;
  });
}
