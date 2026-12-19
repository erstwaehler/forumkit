import { join, resolve } from 'node:path';
import { fail } from './errors';
import type { Environment, VersionPins } from './manifest';
import { readJson, sha256Bytes, treeInventory } from './util';

export const REPO_ROOT = resolve(import.meta.dir, '../../..');
export const OBSERVABILITY_DIR = join(REPO_ROOT, 'infrastructure/observability');
export const SCHEMA_VERSION = 1;

/** Tempo drain bound from the pinned live_store settings: max_trace_live (30s) + flush_check_period (5s). */
export const TEMPO_MAX_TRACE_LIVE_SECONDS = 30;
export const TEMPO_FLUSH_CHECK_SECONDS = 5;
export const TEMPO_FLUSH_OP_TIMEOUT_SECONDS = 300;

export type Ports = {
  readonly otlpGrpc: number;
  readonly otlpHttp: number;
  readonly collectorHealth: number;
  readonly prometheus: number;
  readonly loki: number;
  readonly tempo: number;
  readonly grafana: number;
  readonly alertmanager: number;
};

export const DEV_PORTS: Ports = {
  otlpGrpc: 24317,
  otlpHttp: 24318,
  collectorHealth: 23133,
  prometheus: 29090,
  loki: 23100,
  tempo: 23200,
  grafana: 23000,
  alertmanager: 29093,
};

/** Isolated ports for the restore verification stack so it can never collide with the live stack. */
export const RESTORE_PORTS: Ports = {
  otlpGrpc: 34317,
  otlpHttp: 34318,
  collectorHealth: 33133,
  prometheus: 39090,
  loki: 33100,
  tempo: 33200,
  grafana: 33000,
  alertmanager: 39093,
};

export type DataLayout = {
  readonly root: string;
  readonly data: string;
  readonly objects: string;
  readonly secrets: string;
  readonly targets: string;
  readonly state: string;
  readonly archive: string;
  readonly work: string;
  readonly restore: string;
};

export function dataLayout(root: string): DataLayout {
  return {
    root,
    data: join(root, 'data'),
    objects: join(root, 'objects'),
    secrets: join(root, 'secrets'),
    targets: join(root, 'targets'),
    state: join(root, 'state'),
    archive: join(root, 'archive'),
    work: join(root, 'state', 'work'),
    restore: join(root, 'restore'),
  };
}

export function defaultDataRoot(environment: Environment): string {
  const override = process.env['O11Y_DATA_DIR'];
  if (override !== undefined && override !== '') {
    return resolve(override);
  }
  return join(OBSERVABILITY_DIR, '.data', environment);
}

export type ImagePin = { readonly ref: string; readonly digest: string; readonly version: string };

const IMAGE_KEYS: Record<string, string> = {
  'otel-collector': 'OTELCOL',
  prometheus: 'PROMETHEUS',
  loki: 'LOKI',
  tempo: 'TEMPO',
  grafana: 'GRAFANA',
  alertmanager: 'ALERTMANAGER',
};

export async function loadVersions(
  path = join(OBSERVABILITY_DIR, 'versions.env'),
): Promise<Record<string, ImagePin>> {
  const text = await Bun.file(path).text();
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], match[2]);
    }
  }
  const pins: Record<string, ImagePin> = {};
  for (const [service, prefix] of Object.entries(IMAGE_KEYS)) {
    const image = values.get(`${prefix}_IMAGE`);
    const version = values.get(`${prefix}_VERSION`);
    const digest = values.get(`${prefix}_DIGEST`);
    if (image === undefined || version === undefined || digest === undefined) {
      throw fail('precondition', 'versions_incomplete', `versions.env is missing ${prefix}`);
    }
    pins[service] = { ref: `${image}:${version}`, digest, version };
  }
  return pins;
}

export const toVersionPins = (pins: Record<string, ImagePin>): VersionPins =>
  Object.fromEntries(
    Object.entries(pins).map(([name, pin]) => [name, { version: pin.version, digest: pin.digest }]),
  );

/** Revision hash of the committed configuration tree (no secrets live there). */
export async function configRevision(dir = join(OBSERVABILITY_DIR, 'config')): Promise<string> {
  const inventory = await treeInventory(dir);
  return sha256Bytes(inventory.map((entry) => `${entry.path}:${entry.sha256}`).join('\n'));
}

export type EnvMarker = {
  readonly schema: 1;
  readonly environment: Environment;
  readonly created_at: string;
};

export async function readEnvMarker(layout: DataLayout): Promise<EnvMarker | undefined> {
  return readJson<EnvMarker>(join(layout.root, 'ENVIRONMENT.json'));
}
