import { join } from 'node:path';
import { fail } from './errors';
import type { ObjectEntry } from './manifest';
import { currentStateFromVersions, type ObjectSource, type ObjectStage } from './objects';
import { type S3ArchiveStore, S3CommandError } from './store';
import { ensureDir, removeTree, sha256File } from './util';

/**
 * Loki/Tempo object stores that live in S3 are versioned buckets that only the lock-holding retention controller
 * may delete from. A backup therefore does not copy their bytes: it records, for every key, the exact current
 * version (or an explicit delete marker) and the SHA-256 of that version, taken after every object-store writer
 * has stopped. Restore re-creates exactly that cutoff-current state in a NEW prefix and never writes into the
 * live bucket.
 */

export type S3Location = { readonly bucket: string; readonly prefix: string };

const describeLocation = (location: S3Location): string =>
  `s3://${location.bucket}/${location.prefix}`;

const encodeKey = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

type VersionListing = {
  Versions?: { Key: string; VersionId: string; IsLatest: boolean; Size?: number }[];
  DeleteMarkers?: { Key: string; VersionId: string; IsLatest: boolean }[];
};

async function listVersions(s3: S3ArchiveStore, location: S3Location): Promise<VersionListing> {
  const out = await s3.api([
    's3api',
    'list-object-versions',
    '--bucket',
    location.bucket,
    '--prefix',
    location.prefix,
  ]);
  return JSON.parse(out.trim() === '' ? '{}' : out) as VersionListing;
}

async function hashVersion(
  s3: S3ArchiveStore,
  location: S3Location,
  key: string,
  versionId: string,
  scratch: string,
): Promise<string> {
  await ensureDir(scratch);
  const destination = join(scratch, `hash-${crypto.randomUUID()}`);
  try {
    await s3.api([
      's3api',
      'get-object',
      '--bucket',
      location.bucket,
      '--key',
      `${location.prefix}${key}`,
      '--version-id',
      versionId,
      destination,
    ]);
    return await sha256File(destination);
  } finally {
    await removeTree(destination);
  }
}

export class S3ObjectSource implements ObjectSource {
  readonly needsCopy = false;
  readonly description: string;

  constructor(
    private readonly s3: S3ArchiveStore,
    private readonly location: S3Location,
    private readonly scratch: string,
  ) {
    this.description = describeLocation(location);
  }

  /** What the last `listCurrent` did: how many versions were read and hashed, and how many hashes were reused. */
  lastRun = { hashed: 0, reused: 0 };

  async countCurrent(): Promise<number> {
    return currentStateFromVersions(await listVersions(this.s3, this.location)).length;
  }

  async listCurrent(known: ReadonlyMap<string, string> = new Map()): Promise<ObjectEntry[]> {
    const listing = await listVersions(this.s3, this.location);
    const current = currentStateFromVersions(listing);
    const entries: ObjectEntry[] = [];
    this.lastRun = { hashed: 0, reused: 0 };
    for (const item of current) {
      const key = item.key.slice(this.location.prefix.length);
      if (item.kind === 'delete_marker') {
        entries.push({ key, kind: 'delete_marker', version_id: item.versionId });
        continue;
      }
      // A version never changes, so a hash verified for this exact (key, version) in an earlier backup is reused.
      // Anything new is read and hashed here: a recorded checksum is only a claim until the bytes agree.
      const cached = known.get(`${key}@${item.versionId}`);
      let sha256: string;
      if (cached === undefined) {
        sha256 = await hashVersion(this.s3, this.location, key, item.versionId, this.scratch);
        this.lastRun.hashed += 1;
      } else {
        sha256 = cached;
        this.lastRun.reused += 1;
      }
      entries.push({
        key,
        kind: 'object',
        version_id: item.versionId,
        size: item.size,
        sha256,
      });
    }
    return entries;
  }

  async readTo(): Promise<void> {
    throw fail(
      'unexpected',
      'object_copy_unsupported',
      'S3 object versions are pinned, not copied',
    );
  }
}

export type S3StageOptions = {
  /** The live store the manifest's inventory was taken from. */
  readonly source: S3Location;
  /** A new, empty prefix. Never inside the live store. */
  readonly stage: S3Location;
  readonly scratch: string;
};

/** Restore destination for S3-resident object stores: a NEW prefix, populated by version-pinned server-side copy. */
export class S3ObjectStage implements ObjectStage {
  readonly description: string;
  /** Provenance string an inventory must carry to be staged here (wrong-bucket/wrong-environment guard). */
  readonly expectedSource: string;

  constructor(
    private readonly s3: S3ArchiveStore,
    private readonly options: S3StageOptions,
  ) {
    const { source, stage } = options;
    const sameBucket = source.bucket === stage.bucket;
    const overlaps =
      stage.prefix === '' ||
      source.prefix === '' ||
      stage.prefix.startsWith(source.prefix) ||
      source.prefix.startsWith(stage.prefix);
    if (sameBucket && overlaps) {
      throw fail(
        'precondition',
        'stage_overlaps_live',
        'the restore staging prefix must be disjoint from the live object store',
      );
    }
    if (!stage.prefix.endsWith('/')) {
      throw fail('usage', 'bad_stage_prefix', 'the staging prefix must end with /');
    }
    this.description = describeLocation(stage);
    this.expectedSource = describeLocation(source);
  }

  async materialize(entries: readonly ObjectEntry[]): Promise<void> {
    const { source, stage } = this.options;
    this.s3.requireWritable();
    const existing = await listVersions(this.s3, stage);
    if ((existing.Versions?.length ?? 0) + (existing.DeleteMarkers?.length ?? 0) > 0) {
      throw fail(
        'precondition',
        'restore_target_not_empty',
        'the restore staging prefix already contains objects',
      );
    }
    for (const entry of entries) {
      if (entry.kind === 'delete_marker') {
        // The cutoff-current state of this key is "deleted": nothing is written to the stage.
        continue;
      }
      try {
        await this.s3.api([
          's3api',
          'copy-object',
          '--bucket',
          stage.bucket,
          '--key',
          `${stage.prefix}${entry.key}`,
          '--copy-source',
          `${source.bucket}/${encodeKey(`${source.prefix}${entry.key}`)}?versionId=${entry.version_id}`,
          '--server-side-encryption',
          'aws:kms',
          '--ssekms-key-id',
          this.s3.settings.kmsKeyArn,
        ]);
      } catch (error) {
        if (error instanceof S3CommandError) {
          throw fail(
            'integrity',
            'object_version_unavailable',
            `recorded object version could not be copied: ${entry.key}`,
          );
        }
        throw error;
      }
    }
  }

  async verify(entries: readonly ObjectEntry[]): Promise<void> {
    const { stage, scratch } = this.options;
    const listing = await listVersions(this.s3, stage);
    const staged = new Map(
      currentStateFromVersions(listing).map((item) => [item.key.slice(stage.prefix.length), item]),
    );
    const expected = new Map(entries.map((entry) => [entry.key, entry]));
    for (const [key, item] of staged) {
      const entry = expected.get(key);
      if (entry === undefined || entry.kind !== 'object' || item.kind !== 'object') {
        throw fail(
          'integrity',
          'stage_unexpected_object',
          `the staging prefix holds an object the manifest does not record: ${key}`,
        );
      }
    }
    for (const entry of entries) {
      const item = staged.get(entry.key);
      if (entry.kind === 'delete_marker') {
        if (item !== undefined) {
          throw fail('integrity', 'object_not_deleted', `a deleted key is present in staging`);
        }
        continue;
      }
      if (item === undefined) {
        throw fail(
          'integrity',
          'object_missing',
          `referenced object is missing in staging: ${entry.key}`,
        );
      }
      const actual = await hashVersion(this.s3, stage, entry.key, item.versionId, scratch);
      if (actual !== entry.sha256) {
        throw fail(
          'integrity',
          'object_checksum',
          `object checksum mismatch in staging: ${entry.key}`,
        );
      }
    }
  }
}
