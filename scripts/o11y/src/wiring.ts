import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  configRevision,
  DEV_PORTS,
  dataLayout,
  defaultDataRoot,
  loadVersions,
  OBSERVABILITY_DIR,
  type Ports,
  RESTORE_PORTS,
} from './config';
import { fail } from './errors';
import type { Environment } from './manifest';
import { DirObjectSource } from './objects';
import type { Context } from './ops';
import { captureBaseline, type ProbeConfig, runProbes } from './probes';
import type { RestoreHarness } from './restore';
import { ComposeRuntime } from './runtime';
import {
  CloudOperationLock,
  type FenceRequest,
  LocalOperationLock,
  type OperationLock,
  StateStore,
} from './state';
import { LocalArchiveStore, S3ArchiveStore } from './store';
import { type Clock, type Exec, readJson, sha256Bytes, systemClock, systemExec } from './util';

export const ARCHIVE_PREFIX = 'forumkit-o11y';

/** A custom data root gets its own compose project so a drill can never touch a developer's dev stack. */
export function projectName(environment: Environment, dataRoot: string | undefined): string {
  if (dataRoot === undefined || dataRoot === '') {
    return `forumkit-o11y-${environment}`;
  }
  return `forumkit-o11y-${environment}-${sha256Bytes(dataRoot).slice(0, 6)}`;
}

async function detectEngine(exec: Exec): Promise<'docker' | 'podman'> {
  const forced = process.env['O11Y_ENGINE'];
  if (forced === 'docker' || forced === 'podman') {
    return forced;
  }
  const docker = await exec(['docker', 'compose', 'version']).catch(() => undefined);
  return docker?.code === 0 ? 'docker' : 'podman';
}

function composeEnvironment(
  environment: Environment,
  dataRoot: string,
  ports: Ports,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    O11Y_ENV: environment,
    O11Y_DATA_DIR: dataRoot,
    O11Y_UID: String(process.getuid?.() ?? 1000),
    O11Y_GID: String(process.getgid?.() ?? 1000),
    O11Y_PORT_OTLP_GRPC: String(ports.otlpGrpc),
    O11Y_PORT_OTLP_HTTP: String(ports.otlpHttp),
    O11Y_PORT_COLLECTOR_HEALTH: String(ports.collectorHealth),
    O11Y_PORT_PROMETHEUS: String(ports.prometheus),
    O11Y_PORT_LOKI: String(ports.loki),
    O11Y_PORT_TEMPO: String(ports.tempo),
    O11Y_PORT_GRAFANA: String(ports.grafana),
    O11Y_PORT_ALERTMANAGER: String(ports.alertmanager),
    ...extra,
  };
}

export type Wiring = {
  readonly ctx: Context;
  readonly harness: RestoreHarness;
  readonly engine: 'docker' | 'podman';
};

/**
 * Lock selection. `O11Y_LOCK_COMMAND` points at FK-003A's `scripts/cloud/operation-lock`. Taking over a lock held
 * by a stopped writer additionally needs the operator's explicit proof (never inferred):
 * `O11Y_FENCE_PRIOR_EXECUTION`, `O11Y_FENCE_CONFIRM_TERMINATED=true`, `O11Y_FENCE_REASON`.
 */
export function lockFromEnvironment(
  exec: Exec,
  environment: Environment,
  local: () => OperationLock,
  env: Record<string, string | undefined> = process.env,
): OperationLock {
  const command = env['O11Y_LOCK_COMMAND'];
  if (command === undefined || command === '') {
    return local();
  }
  const prior = env['O11Y_FENCE_PRIOR_EXECUTION'];
  const fence: FenceRequest | undefined =
    prior === undefined || prior === ''
      ? undefined
      : {
          priorExecutionId: prior,
          confirmPriorTerminated: env['O11Y_FENCE_CONFIRM_TERMINATED'] === 'true',
          reason: env['O11Y_FENCE_REASON'] ?? '',
        };
  return new CloudOperationLock(exec, environment, command, fence);
}

export const LOCAL_S3_UNSET_ENV = [
  'AWS_PROFILE',
  'AWS_SESSION_TOKEN',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
] as const;

export const LOCAL_S3_ENV = (endpoint: string): Record<string, string> => ({
  AWS_ENDPOINT_URL: endpoint,
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  AWS_DEFAULT_REGION: 'eu-central-1',
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_PAGER: '',
});

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Local S3-compatible archive for development and tests (for example moto). It exists so the real S3 adapter,
 * including version-pinned reads and conditional writes, can be exercised without any AWS account. Only a loopback
 * endpoint is accepted, credentials are fixed dummies, and any real AWS credentials or profile in the caller's
 * environment are ignored for these calls. Production never reads these variables.
 */
export function localS3FromEnvironment(
  exec: Exec,
  env: Record<string, string | undefined> = process.env,
): { archive: S3ArchiveStore; exec: Exec } | undefined {
  const endpoint = env['O11Y_DEV_S3_ENDPOINT'];
  if (endpoint === undefined || endpoint === '') {
    return undefined;
  }
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    throw fail('usage', 'bad_s3_endpoint', 'O11Y_DEV_S3_ENDPOINT is not a URL');
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw fail(
      'precondition',
      's3_endpoint_not_loopback',
      'the development S3 endpoint must be a loopback address; refusing to use it',
    );
  }
  const bucket = env['O11Y_DEV_S3_BUCKET'];
  if (bucket === undefined || bucket === '') {
    throw fail(
      'usage',
      'missing_s3_bucket',
      'O11Y_DEV_S3_BUCKET is required with O11Y_DEV_S3_ENDPOINT',
    );
  }
  const account = env['O11Y_DEV_S3_ACCOUNT_ID'] ?? '123456789012';
  const scoped: Exec = (command, options) =>
    exec(command, {
      ...options,
      // Only the static dummy credentials below may be used: any profile, role or web-identity credentials the
      // developer has configured must not reach a local-endpoint call (and the endpoint is loopback regardless).
      unsetEnv: [...LOCAL_S3_UNSET_ENV, ...(options?.unsetEnv ?? [])],
      env: { ...(options?.env ?? {}), ...LOCAL_S3_ENV(endpoint) },
    });
  return {
    exec: scoped,
    archive: new S3ArchiveStore(
      {
        bucket,
        region: 'eu-central-1',
        kmsKeyArn: `arn:aws:kms:eu-central-1:${account}:key/local-test`,
        expectedAccountId: account,
        allowWrites: true,
      },
      scoped,
    ),
  };
}

/** Host identity recorded in manifests. Supplied by whoever knows it (EC2 instance and volume IDs). */
export function hostFromEnvironment(env: Record<string, string | undefined> = process.env): {
  host?: NonNullable<Context['host']>;
} {
  const instanceId = env['O11Y_INSTANCE_ID'];
  const volumes = (env['O11Y_VOLUME_IDS'] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
    .map((id) => ({ id, role: 'data' }));
  if ((instanceId === undefined || instanceId === '') && volumes.length === 0) {
    return {};
  }
  return { host: { instanceId: instanceId === '' ? null : (instanceId ?? null), volumes } };
}

/** Local development wiring: compose runtime, local filesystem archive store standing in for S3. */
export async function wireDev(
  options: { clock?: Clock; exec?: Exec; dataRoot?: string } = {},
): Promise<Wiring> {
  const clock = options.clock ?? systemClock;
  const exec = options.exec ?? systemExec;
  const environment: Environment = 'dev';
  const root = options.dataRoot ?? defaultDataRoot(environment);
  const layout = dataLayout(root);
  const engine = await detectEngine(exec);
  const composeDir = join(OBSERVABILITY_DIR, 'compose');
  const files = [
    join(composeDir, 'compose.yml'),
    ...(engine === 'podman' ? [join(composeDir, 'compose.podman.yml')] : []),
  ];
  const runtime = new ComposeRuntime(
    {
      project: projectName(environment, options.dataRoot ?? process.env['O11Y_DATA_DIR']),
      environment: composeEnvironment(environment, root, DEV_PORTS),
      ports: DEV_PORTS,
      composeFiles: files,
      profiles: ['full'],
      engine,
    },
    exec,
    clock,
  );
  const now = (): Date => clock.now();
  const localS3 = localS3FromEnvironment(exec);
  const pins = await loadVersions();
  // Secrets and synthetic probe settings are read when a probe runs, not when wiring is built: a first-time `up`
  // creates them after wiring.
  const probeConfig = async (ports: Ports): Promise<ProbeConfig> => {
    const synthetic = await readJson<{
      trace_ids: string[];
      promql: string[];
      loki_selector: string;
    }>(join(root, 'synthetic.json'));
    const password = (
      await Bun.file(join(layout.secrets, 'grafana-admin-password'))
        .text()
        .catch(() => '')
    ).trim();
    return {
      ports,
      fetch: (url, init) => fetch(url, init),
      grafanaUser: 'forumkit-admin',
      grafanaPassword: password,
      promql: synthetic?.promql ?? [],
      lokiSelector: synthetic?.loki_selector ?? '{service_name="forumkit-synthetic"}',
      lokiWindowSeconds: 6 * 3600,
      traceIds: synthetic?.trace_ids ?? [],
      now,
    };
  };
  const ctx: Context = {
    environment,
    layout,
    configDir: join(OBSERVABILITY_DIR, 'config'),
    runtime,
    archive: localS3?.archive ?? new LocalArchiveStore(layout.archive),
    archivePrefix: ARCHIVE_PREFIX,
    kmsKeyArn: null,
    // One environment lock: FK-003A's `operation-lock` CLI when O11Y_LOCK_COMMAND is set (cloud-owned, fenced),
    // otherwise the local file lock (dev and tests only; it is never used for prod).
    lock: lockFromEnvironment(
      exec,
      environment,
      () => new LocalOperationLock(layout.state, environment, now),
    ),
    ...hostFromEnvironment(),
    state: new StateStore(layout.state, environment, now),
    clock,
    exec,
    pins,
    configRevision: await configRevision(),
    objects: {
      loki: new DirObjectSource(join(layout.objects, 'loki')),
      tempo: new DirObjectSource(join(layout.objects, 'tempo')),
    },
    hooks: { captureBaseline: async () => captureBaseline(await probeConfig(DEV_PORTS)) },
    executionId: crypto.randomUUID(),
    retentionDays: 93,
    log: (event) => process.stderr.write(`${JSON.stringify(event)}\n`),
  };
  const harness: RestoreHarness = {
    verificationRuntime(restoreLayout, configDir) {
      const id = restoreLayout.root.split('/').pop() ?? 'restore';
      // Tempo's object directory is deliberately EMPTY here: a trace can only be answered from the archived
      // live-store WAL / local blocks, never from a pre-existing or copied object-store copy.
      const emptyTempoObjects = join(restoreLayout.root, 'empty-tempo-objects');
      mkdirSync(emptyTempoObjects, { recursive: true, mode: 0o750 });
      return {
        ports: RESTORE_PORTS,
        runtime: new ComposeRuntime(
          {
            project: `forumkit-o11y-${environment}-${id}`.toLowerCase(),
            environment: composeEnvironment(environment, restoreLayout.root, RESTORE_PORTS, {
              O11Y_CONFIG_DIR: configDir,
              O11Y_SECRETS_DIR: layout.secrets,
              O11Y_TARGETS_DIR: layout.targets,
              // The restored stack cannot reach S3: storage is local filesystem on the scratch volume.
              O11Y_OBJECT_STORE: 'filesystem',
              O11Y_TEMPO_BACKEND: 'local',
              O11Y_TEMPO_OBJECTS_DIR: emptyTempoObjects,
            }),
            ports: RESTORE_PORTS,
            composeFiles: files,
            profiles: ['prometheus', 'loki', 'tempo', 'alertmanager', 'grafana'],
            engine,
          },
          exec,
          clock,
        ),
      };
    },
    runProbes: async (ports, baseline) => runProbes(await probeConfig(ports), baseline),
    async listTsdbBlocks(prometheusDir) {
      const image = pins['prometheus'];
      if (image === undefined) {
        throw fail('precondition', 'versions_incomplete', 'no Prometheus pin');
      }
      // promtool opens the DB through a sandbox directory inside the path, so it needs a writable mount. This is
      // the scratch restore copy (never live data); the sandbox is removed on exit and the WAL is not modified.
      const result = await exec([
        engine,
        'run',
        '--rm',
        '--security-opt',
        'label=disable',
        ...(engine === 'podman' ? ['--userns=keep-id'] : []),
        '--user',
        `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        '--entrypoint',
        'promtool',
        '-v',
        `${prometheusDir}:/p`,
        image.ref,
        'tsdb',
        'list',
        '/p',
      ]);
      if (result.code !== 0) {
        throw fail('integrity', 'tsdb_list_failed', 'promtool could not list the restored TSDB');
      }
      return Math.max(0, result.stdout.trim().split('\n').length - 1);
    },
    async grafanaIntegrity(databasePath) {
      const database = new Database(databasePath, { readonly: true });
      try {
        const row = database.query('PRAGMA integrity_check').get() as {
          integrity_check: string;
        } | null;
        if (row?.integrity_check !== 'ok') {
          throw fail('integrity', 'grafana_db_corrupt', 'Grafana database failed integrity_check');
        }
      } finally {
        database.close();
      }
    },
  };
  return { ctx, harness, engine };
}
