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
import { LocalOperationLock, StateStore } from './state';
import { LocalArchiveStore } from './store';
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
    archive: new LocalArchiveStore(layout.archive),
    archivePrefix: ARCHIVE_PREFIX,
    kmsKeyArn: null,
    lock: new LocalOperationLock(layout.state, environment, now),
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
