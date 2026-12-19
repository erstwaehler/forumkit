import { fail } from './errors';
import { canonicalJson, sha256Bytes, type TreeEntry } from './util';

export const MANIFEST_VERSION = 'forumkit-observability-backup/v1';
export const ENV_MARKER_VERSION = 1;

export type Environment = 'dev' | 'prod';
export const isEnvironment = (value: string): value is Environment =>
  value === 'dev' || value === 'prod';

/** Stateful data roles archived from the stopped host. Order is the restore/verify order. */
export const DATA_ROLES = [
  'prometheus',
  'loki',
  'tempo',
  'collector',
  'grafana',
  'alertmanager',
] as const;
export type DataRole = (typeof DATA_ROLES)[number];
export const ARCHIVE_ROLES = [...DATA_ROLES, 'config'] as const;
export type ArchiveRole = (typeof ARCHIVE_ROLES)[number];

/** Subtrees that hold write-ahead/queued state; inventoried separately so restore proves they came back. */
export const WAL_PATHS: Record<DataRole, readonly string[]> = {
  prometheus: ['wal', 'chunks_head'],
  loki: ['wal'],
  tempo: ['live-store', 'wal'],
  collector: ['.'],
  grafana: [],
  alertmanager: [],
};

export type ArchiveAsset = {
  readonly key: string;
  readonly version_id: string;
  readonly size: number;
  readonly sha256: string;
};

export type ComponentRecord = {
  readonly archive: ArchiveAsset;
  readonly files: readonly TreeEntry[];
  readonly wal_files: readonly string[];
  readonly health: { readonly stopped_cleanly: boolean; readonly detail: string };
};

export type ObjectEntry =
  | {
      readonly key: string;
      readonly kind: 'object';
      readonly version_id: string;
      readonly size: number;
      readonly sha256: string;
    }
  | { readonly key: string; readonly kind: 'delete_marker'; readonly version_id: string };

export type ObjectInventoryRecord = {
  readonly store: 'loki' | 'tempo';
  readonly entries: readonly ObjectEntry[];
};

export type BaselineProbe = {
  readonly name: string;
  readonly kind:
    | 'prometheus'
    | 'loki'
    | 'tempo-trace'
    | 'grafana-dashboards'
    | 'rules'
    | 'alertmanager';
  readonly query: string;
  readonly expected: unknown;
};

export type Manifest = {
  readonly manifest_version: typeof MANIFEST_VERSION;
  readonly environment: Environment;
  readonly backup_id: string;
  readonly operation_id: string;
  readonly kind: 'backup' | 'freeze';
  readonly created_at: string;
  readonly completed_at: string;
  /** Nominal archive expiry. It makes the checkpoint eligible for removal; it is not a delete deadline. */
  readonly expires_at: string;
  readonly host: {
    readonly instance_id: string | null;
    readonly volumes: readonly { readonly id: string; readonly role: string }[];
  };
  readonly software: {
    readonly schema_version: number;
    readonly images: Readonly<Record<string, { readonly ref: string; readonly digest: string }>>;
    readonly config_revision: string;
  };
  readonly consistency: {
    readonly method: 'stopped-service-copy';
    readonly collector_stopped_at: string;
    readonly tempo_drain_until: string;
    readonly tempo_drain_seconds: number;
    readonly loki_flush: 'ok' | 'failed';
    /** Block completions Tempo cancelled at SIGTERM; their data was archived in the live-store WAL. */
    readonly tempo_deferred_block_completions: number;
    readonly telemetry_gap: { readonly from: string; readonly to: string | null };
  };
  readonly components: Readonly<Record<ArchiveRole, ComponentRecord>>;
  readonly object_inventories: readonly {
    readonly store: 'loki' | 'tempo';
    readonly inventory: ArchiveAsset;
    readonly entry_count: number;
    readonly copied_objects: boolean;
  }[];
  readonly storage: { readonly archive: string; readonly kms_key_arn: string | null };
  readonly baseline: readonly BaselineProbe[];
  readonly completion: {
    readonly state: 'complete';
    readonly verified_at: string;
    readonly all_assets_verified: true;
  };
  readonly manifest_sha256: string;
};

export type ManifestBody = Omit<Manifest, 'manifest_sha256'>;

export function sealManifest(body: ManifestBody): Manifest {
  return { ...body, manifest_sha256: sha256Bytes(canonicalJson(body)) };
}

export function manifestKey(
  archivePrefix: string,
  environment: Environment,
  backupId: string,
): string {
  return `${archivePrefix}/${environment}/manifests/${backupId}.json`;
}

export function assetKey(
  archivePrefix: string,
  environment: Environment,
  operationId: string,
  name: string,
  sha256: string,
  attempt = 1,
): string {
  const suffix = attempt > 1 ? `.a${attempt}` : '';
  return `${archivePrefix}/${environment}/assets/${operationId}/${name}-${sha256}${suffix}`;
}

/** Structural validation of untrusted JSON. Fails closed with `integrity` on any deviation. */
export function parseManifest(text: string): Manifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw fail('integrity', 'manifest_corrupt', 'manifest is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw fail('integrity', 'manifest_corrupt', 'manifest is not an object');
  }
  const record = parsed as Record<string, unknown>;
  if (record['manifest_version'] !== MANIFEST_VERSION) {
    throw fail('integrity', 'manifest_version', 'unsupported manifest version');
  }
  const required = [
    'environment',
    'backup_id',
    'operation_id',
    'kind',
    'created_at',
    'expires_at',
    'software',
    'consistency',
    'components',
    'object_inventories',
    'completion',
    'manifest_sha256',
  ];
  for (const field of required) {
    if (!(field in record)) {
      throw fail('integrity', 'manifest_incomplete', `manifest is missing ${field}`);
    }
  }
  const completion = record['completion'] as Record<string, unknown> | undefined;
  if (completion?.['state'] !== 'complete' || completion['all_assets_verified'] !== true) {
    throw fail('integrity', 'manifest_incomplete', 'manifest has no verified completion marker');
  }
  const components = record['components'] as Record<string, unknown>;
  for (const role of ARCHIVE_ROLES) {
    if (components[role] === undefined) {
      throw fail('integrity', 'manifest_incomplete', `manifest has no ${role} component`);
    }
  }
  const { manifest_sha256: claimed, ...body } = record;
  if (typeof claimed !== 'string' || sha256Bytes(canonicalJson(body)) !== claimed) {
    throw fail('integrity', 'manifest_digest', 'manifest digest does not match its content');
  }
  return record as unknown as Manifest;
}

export type VersionPins = Readonly<
  Record<string, { readonly version: string; readonly digest: string }>
>;

/**
 * A manifest can be restored only onto the same pinned component versions and schema. Different
 * versions are refused (no silent upgrade/downgrade of on-disk formats); an operator must restore with
 * the manifest's own pins or run a reviewed migration.
 */
export function assertCompatible(
  manifest: Manifest,
  current: VersionPins,
  schemaVersion: number,
): void {
  if (manifest.software.schema_version !== schemaVersion) {
    throw fail(
      'integrity',
      'schema_incompatible',
      'manifest schema version differs from this tooling',
    );
  }
  for (const [name, pin] of Object.entries(current)) {
    const recorded = manifest.software.images[name];
    if (recorded === undefined) {
      throw fail('integrity', 'version_incompatible', `manifest does not record ${name}`);
    }
    if (recorded.digest !== pin.digest) {
      throw fail(
        'integrity',
        'version_incompatible',
        `${name} image digest differs from the manifest (restore with the manifest's pinned versions)`,
      );
    }
  }
}

export function assertEnvironment(manifest: Manifest, expected: Environment): void {
  if (manifest.environment !== expected) {
    throw fail(
      'precondition',
      'wrong_environment',
      `manifest belongs to a different environment than ${expected}; cross-environment restore is refused`,
    );
  }
}
