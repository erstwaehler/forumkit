import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataLayout, type ImagePin, RESTORE_PORTS } from '../src/config';
import type { BaselineProbe } from '../src/manifest';
import { DirObjectSource } from '../src/objects';
import type { Context } from '../src/ops';
import type { RestoreHarness } from '../src/restore';
import {
  type Runtime,
  SERVICES,
  type ServiceName,
  type ServiceState,
  type StopResult,
} from '../src/runtime';
import { LocalOperationLock, type PidProbe, StateStore } from '../src/state';
import { LocalArchiveStore, type LocalFaults } from '../src/store';
import { ensureDir, systemExec, virtualClock, writeJsonAtomic } from '../src/util';

export class FakeRuntime implements Runtime {
  readonly description = 'fake';
  readonly states = new Map<ServiceName, 'running' | 'stopped' | 'missing'>();
  readonly events: string[] = [];
  readonly stopOverrides = new Map<ServiceName, Partial<StopResult>>();
  readonly notReady = new Set<ServiceName>();
  readonly failUp = new Set<ServiceName>();
  removed = 0;
  flushFails = false;

  constructor(initial: 'running' | 'stopped' = 'running') {
    for (const name of SERVICES) {
      this.states.set(name, initial);
    }
  }

  async status(): Promise<ServiceState[]> {
    return SERVICES.map((name) => ({ name, state: this.states.get(name) ?? 'missing' }));
  }

  async up(services: readonly ServiceName[]): Promise<void> {
    for (const service of services) {
      if (this.failUp.has(service)) {
        throw new Error(`cannot start ${service}`);
      }
      this.events.push(`up:${service}`);
      this.states.set(service, 'running');
    }
  }

  async stop(service: ServiceName): Promise<StopResult> {
    this.events.push(`stop:${service}`);
    this.states.set(service, 'stopped');
    return {
      service,
      stoppedAt: new Date('2026-12-18T10:00:00.000Z'),
      exitCode: 0,
      clean: true,
      flushErrors: [],
      deferred: [],
      ...(this.stopOverrides.get(service) ?? {}),
    };
  }

  async ready(service: ServiceName): Promise<boolean> {
    return !this.notReady.has(service) && this.states.get(service) === 'running';
  }

  async flushLoki(): Promise<void> {
    this.events.push('flush:loki');
    if (this.flushFails) {
      throw new Error('flush failed');
    }
  }

  async tempoCompletionQueue(): Promise<number | null> {
    return 0;
  }

  async removeRuntime(): Promise<void> {
    this.events.push('remove-runtime');
    this.removed += 1;
    for (const name of SERVICES) {
      this.states.set(name, 'missing');
    }
  }
}

export const PINS: Record<string, ImagePin> = Object.fromEntries(
  SERVICES.map((name) => [
    name,
    { ref: `example/${name}:1`, digest: `sha256:${name.padEnd(64, '0')}`, version: '1' },
  ]),
);

export const SAMPLE_BASELINE: BaselineProbe[] = [
  {
    name: 'prometheus-1',
    kind: 'prometheus',
    query: '{"expr":"up","time":1}',
    expected: [['{}', '1']],
  },
];

export type Fixture = {
  readonly ctx: Context;
  readonly runtime: FakeRuntime;
  readonly archive: LocalArchiveStore;
  readonly root: string;
  readonly clock: ReturnType<typeof virtualClock>;
  readonly state: StateStore;
};

export async function makeFixture(
  options: {
    faults?: LocalFaults;
    initial?: 'running' | 'stopped';
    pidAlive?: PidProbe;
    environment?: 'dev' | 'prod';
    pins?: Record<string, ImagePin>;
    root?: string;
    runtime?: FakeRuntime;
  } = {},
): Promise<Fixture> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'o11y-test-')));
  const layout = dataLayout(root);
  const clock = virtualClock();
  const runtime = options.runtime ?? new FakeRuntime(options.initial ?? 'running');
  const environment = options.environment ?? 'dev';
  const configDir = join(root, 'config-src');
  const files: Record<string, string> = {
    'data/prometheus/wal/00000001': 'wal-segment',
    'data/prometheus/01ABC/chunks/000001': 'chunk',
    'data/loki/wal/segment': 'loki-wal',
    'data/tempo/live-store/traces/wal-1': 'tempo-live-wal',
    'data/tempo/wal/blk': 'tempo-wal',
    'data/collector/exporter_otlp.db': 'queue',
    'data/grafana/grafana.db': 'sqlite',
    'data/alertmanager/silences': 'silences',
    'objects/loki/chunks/a': 'loki-chunk-a',
    'objects/tempo/blocks/t1/data.parquet': 'tempo-block',
    'config-src/prometheus.yml': 'global: {}',
  };
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await ensureDir(join(full, '..'));
    await Bun.write(full, content);
  }
  await writeJsonAtomic(join(root, 'ENVIRONMENT.json'), {
    schema: 1,
    environment,
    created_at: clock.now().toISOString(),
  });
  const archive = new LocalArchiveStore(layout.archive, options.faults ?? {});
  const now = (): Date => clock.now();
  const state = new StateStore(layout.state, environment, now);
  const ctx: Context = {
    environment,
    layout,
    configDir,
    runtime,
    archive,
    archivePrefix: 'forumkit-o11y',
    kmsKeyArn: null,
    lock: new LocalOperationLock(layout.state, environment, now, options.pidAlive ?? (() => false)),
    state,
    clock,
    exec: systemExec,
    pins: options.pins ?? PINS,
    configRevision: 'cfg-rev-1',
    objects: {
      loki: new DirObjectSource(join(layout.objects, 'loki')),
      tempo: new DirObjectSource(join(layout.objects, 'tempo')),
    },
    hooks: { captureBaseline: async () => SAMPLE_BASELINE },
    executionId: crypto.randomUUID(),
    retentionDays: 93,
    log: () => undefined,
  };
  return { ctx, runtime, archive, root, clock, state };
}

export class FakeHarness implements RestoreHarness {
  readonly runtime = new FakeRuntime('stopped');
  probesOk = true;
  integrityFails = false;
  verificationRuntime() {
    return { runtime: this.runtime, ports: RESTORE_PORTS };
  }
  async runProbes(_ports: unknown, baseline: readonly BaselineProbe[]) {
    return baseline.map((probe) => ({
      name: probe.name,
      ok: this.probesOk,
      detail: this.probesOk ? 'ok' : 'differs',
    }));
  }
  async listTsdbBlocks(): Promise<number> {
    return 1;
  }
  async grafanaIntegrity(): Promise<void> {
    if (this.integrityFails) {
      throw new Error('corrupt');
    }
  }
}
