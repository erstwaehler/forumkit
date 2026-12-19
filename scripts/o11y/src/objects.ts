import { copyFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fail } from './errors';
import type { ObjectEntry } from './manifest';
import { ensureDir, exists, sha256File, treeInventory } from './util';

/**
 * Cutoff-current view of the Loki/Tempo object store: exactly one current state per key, either the
 * `IsLatest` object version (with checksum) or an explicit current delete marker. Taken only after every
 * object-store writer is stopped.
 */
export interface ObjectSource {
  readonly description: string;
  /** True when the store is not independently durable (a directory), so backup must copy the bytes. */
  readonly needsCopy: boolean;
  /**
   * `known` maps `<key>@<versionId>` to a SHA-256 already verified in an earlier backup. S3 versions are immutable,
   * so a hash recorded for an exact (key, version) never needs recomputing; only new versions are read.
   */
  listCurrent(known?: ReadonlyMap<string, string>): Promise<ObjectEntry[]>;
  /** Number of current entries, without reading object bytes. */
  countCurrent(): Promise<number>;
  readTo(entry: Extract<ObjectEntry, { kind: 'object' }>, destination: string): Promise<void>;
}

/** Destination for restore: a new, empty staging prefix. Never the live object store. */
export interface ObjectStage {
  readonly description: string;
  /** For S3-resident stores: the provenance an inventory must carry to be staged here. */
  readonly expectedSource?: string;
  materialize(
    entries: readonly ObjectEntry[],
    fetch: (entry: Extract<ObjectEntry, { kind: 'object' }>, destination: string) => Promise<void>,
  ): Promise<void>;
  verify(entries: readonly ObjectEntry[]): Promise<void>;
}

const versionFor = (sha256: string): string => `sha256-${sha256}`;

/**
 * Filesystem stand-in for the versioned S3 bucket used by local/dev. A file is the current version with
 * `version_id = sha256-<hash>`; an absent file has no current object. (Real S3 adds delete markers; those are
 * covered by the S3 source adapter and unit tests with explicit delete-marker entries.)
 */
export class DirObjectSource implements ObjectSource {
  readonly needsCopy = true;
  readonly description: string;

  constructor(private readonly root: string) {
    this.description = `dir:${root}`;
  }

  async countCurrent(): Promise<number> {
    return (await treeInventory(this.root)).length;
  }

  async listCurrent(): Promise<ObjectEntry[]> {
    const inventory = await treeInventory(this.root);
    return inventory.map((file) => ({
      key: file.path,
      kind: 'object',
      version_id: versionFor(file.sha256),
      size: file.size,
      sha256: file.sha256,
    }));
  }

  async readTo(
    entry: Extract<ObjectEntry, { kind: 'object' }>,
    destination: string,
  ): Promise<void> {
    await ensureDir(dirname(destination));
    await copyFile(join(this.root, entry.key), destination);
  }
}

export class DirObjectStage implements ObjectStage {
  readonly description: string;

  constructor(private readonly root: string) {
    this.description = `dir-stage:${root}`;
  }

  async materialize(
    entries: readonly ObjectEntry[],
    fetch: (entry: Extract<ObjectEntry, { kind: 'object' }>, destination: string) => Promise<void>,
  ): Promise<void> {
    await ensureDir(this.root);
    for (const entry of entries) {
      const target = join(this.root, entry.key);
      if (entry.kind === 'delete_marker') {
        // The cutoff-current state of this key is "deleted": make sure no older bytes are visible.
        await rm(target, { force: true });
        continue;
      }
      await ensureDir(dirname(target));
      await fetch(entry, target);
    }
  }

  async verify(entries: readonly ObjectEntry[]): Promise<void> {
    for (const entry of entries) {
      const target = join(this.root, entry.key);
      if (entry.kind === 'delete_marker') {
        if (await exists(target)) {
          throw fail(
            'integrity',
            'object_not_deleted',
            'a key recorded as deleted is present in staging',
          );
        }
        continue;
      }
      if (!(await exists(target))) {
        throw fail(
          'integrity',
          'object_missing',
          `referenced object is missing in staging: ${entry.key}`,
        );
      }
      if ((await sha256File(target)) !== entry.sha256) {
        throw fail(
          'integrity',
          'object_checksum',
          `object checksum mismatch in staging: ${entry.key}`,
        );
      }
    }
  }
}

type S3Version = {
  Key: string;
  VersionId: string;
  IsLatest: boolean;
  Size?: number;
};

/** Pure parser for `aws s3api list-object-versions` output: one current state per key. */
export function currentStateFromVersions(listing: {
  Versions?: S3Version[];
  DeleteMarkers?: S3Version[];
}): { key: string; kind: 'object' | 'delete_marker'; versionId: string; size: number }[] {
  const current = new Map<
    string,
    { key: string; kind: 'object' | 'delete_marker'; versionId: string; size: number }
  >();
  for (const version of listing.Versions ?? []) {
    if (version.IsLatest) {
      current.set(version.Key, {
        key: version.Key,
        kind: 'object',
        versionId: version.VersionId,
        size: version.Size ?? 0,
      });
    }
  }
  for (const marker of listing.DeleteMarkers ?? []) {
    if (marker.IsLatest) {
      current.set(marker.Key, {
        key: marker.Key,
        kind: 'delete_marker',
        versionId: marker.VersionId,
        size: 0,
      });
    }
  }
  return [...current.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
}
