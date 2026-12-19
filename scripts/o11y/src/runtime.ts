import { join } from 'node:path';
import { OBSERVABILITY_DIR, type Ports } from './config';
import { fail } from './errors';
import type { Clock, CommandResult, Exec } from './util';

/** Start order. The Collector (the only ingestion boundary) starts last and stops first. */
export const SERVICES = [
  'prometheus',
  'loki',
  'tempo',
  'alertmanager',
  'grafana',
  'otel-collector',
] as const;
export type ServiceName = (typeof SERVICES)[number];

export type ServiceState = {
  readonly name: ServiceName;
  readonly state: 'running' | 'stopped' | 'missing';
};

export type StopResult = {
  readonly service: ServiceName;
  readonly stoppedAt: Date;
  /** Exit code of the container process, null if unknown. 0 means the service handled SIGTERM cleanly. */
  readonly exitCode: number | null;
  readonly clean: boolean;
  /** Error-level log lines mentioning flush/shutdown emitted during this stop (content-free summaries). */
  readonly flushErrors: readonly string[];
  /**
   * Benign shutdown cancellations (e.g. Tempo "context canceled" while completing a block). The data stays in the
   * WAL and is replayed on start, and the WAL is archived, so these are recorded but do not abort the capture.
   */
  readonly deferred: readonly string[];
};

/** Port over the container runtime so lifecycle logic is testable without containers. */
export interface Runtime {
  readonly description: string;
  status(): Promise<ServiceState[]>;
  up(services: readonly ServiceName[]): Promise<void>;
  stop(service: ServiceName, graceSeconds: number): Promise<StopResult>;
  ready(service: ServiceName): Promise<boolean>;
  flushLoki(): Promise<void>;
  /** Blocks queued for completion in Tempo's live-store (null if unreadable). 0 means nothing is mid-flight. */
  tempoCompletionQueue(): Promise<number | null>;
  /** Remove containers/networks only. Data directories and volumes are never touched. */
  removeRuntime(): Promise<void>;
}

export type ComposeRuntimeConfig = {
  readonly project: string;
  readonly environment: Record<string, string>;
  readonly ports: Ports;
  readonly composeFiles: readonly string[];
  readonly profiles: readonly string[];
  readonly engine: 'docker' | 'podman';
};

const READY_PATH: Record<ServiceName, (ports: Ports) => string> = {
  prometheus: (p) => `http://127.0.0.1:${p.prometheus}/-/ready`,
  loki: (p) => `http://127.0.0.1:${p.loki}/ready`,
  tempo: (p) => `http://127.0.0.1:${p.tempo}/ready`,
  alertmanager: (p) => `http://127.0.0.1:${p.alertmanager}/-/ready`,
  grafana: (p) => `http://127.0.0.1:${p.grafana}/api/health`,
  'otel-collector': (p) => `http://127.0.0.1:${p.collectorHealth}/`,
};

export class ComposeRuntime implements Runtime {
  readonly description: string;

  constructor(
    private readonly config: ComposeRuntimeConfig,
    private readonly exec: Exec,
    private readonly clock: Clock,
  ) {
    this.description = `compose:${config.project}`;
  }

  private compose(args: readonly string[]): Promise<CommandResult> {
    const files = this.config.composeFiles.flatMap((file) => ['-f', file]);
    const profiles = this.config.profiles.flatMap((profile) => ['--profile', profile]);
    return this.exec(
      [
        this.config.engine,
        'compose',
        '--env-file',
        join(OBSERVABILITY_DIR, 'versions.env'),
        '-p',
        this.config.project,
        ...files,
        ...profiles,
        ...args,
      ],
      { cwd: join(OBSERVABILITY_DIR, 'compose'), env: this.config.environment },
    );
  }

  private containerName(service: ServiceName): string {
    return `${this.config.project}-${service}-1`;
  }

  async status(): Promise<ServiceState[]> {
    const states: ServiceState[] = [];
    for (const name of SERVICES) {
      const result = await this.exec([
        this.config.engine,
        'inspect',
        '--format',
        '{{.State.Status}}',
        this.containerName(name),
      ]);
      if (result.code !== 0) {
        states.push({ name, state: 'missing' });
      } else {
        states.push({ name, state: result.stdout.trim() === 'running' ? 'running' : 'stopped' });
      }
    }
    return states;
  }

  async up(services: readonly ServiceName[]): Promise<void> {
    const result = await this.compose(['up', '-d', '--no-recreate', ...services]);
    if (result.code !== 0) {
      throw fail(
        'unexpected',
        'compose_up_failed',
        `compose up failed: ${result.stderr.slice(-300)}`,
      );
    }
  }

  async stop(service: ServiceName, graceSeconds: number): Promise<StopResult> {
    const startedAt = this.clock.now();
    const result = await this.compose(['stop', '-t', String(graceSeconds), service]);
    const stoppedAt = this.clock.now();
    if (result.code !== 0) {
      throw fail('unexpected', 'compose_stop_failed', `could not stop ${service}`);
    }
    const inspect = await this.exec([
      this.config.engine,
      'inspect',
      '--format',
      '{{.State.ExitCode}}',
      this.containerName(service),
    ]);
    const exitCode = inspect.code === 0 ? Number.parseInt(inspect.stdout.trim(), 10) : null;
    const logs = await this.exec([
      this.config.engine,
      'logs',
      '--since',
      startedAt.toISOString(),
      this.containerName(service),
    ]);
    const errorLines = `${logs.stdout}\n${logs.stderr}`
      .split('\n')
      .filter((line) => /"level":"error"|level=error/i.test(line))
      .map((line) => line.replace(/"ts":"[^"]*"|ts=\S+|\/var\/[^\s"]+/g, '').slice(0, 160));
    // Observed on the pinned images (Tempo 3.1.1): an idle backend worker logs "no jobs found" at error level, and a
    // SIGTERM during block completion logs "context canceled" with the block left in the WAL.
    // The compaction/retention backend worker and scheduler also log idle/cancelled RPC errors (e.g. "nil job received");
    // they do not touch the live-store WAL that backup archives.
    const benign =
      /backendworker|backendscheduler|backend-scheduler|no jobs found|nil job received|queue is stopped/i;
    const deferred = errorLines.filter(
      (line) => /context canceled/i.test(line) && !benign.test(line),
    );
    const flushErrors = errorLines.filter(
      (line) => !/context canceled/i.test(line) && !benign.test(line),
    );
    return { service, stoppedAt, exitCode, clean: exitCode === 0, flushErrors, deferred };
  }

  async ready(service: ServiceName): Promise<boolean> {
    try {
      const response = await fetch(READY_PATH[service](this.config.ports), {
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async flushLoki(): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${this.config.ports.loki}/flush`, {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw fail('unexpected', 'loki_flush_failed', `Loki flush returned ${response.status}`);
    }
  }

  async tempoCompletionQueue(): Promise<number | null> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.config.ports.tempo}/metrics`, {
        signal: AbortSignal.timeout(5000),
      });
      const match = /^tempo_live_store_complete_queue_length\s+(\d+)/m.exec(await response.text());
      return match?.[1] === undefined ? null : Number.parseInt(match[1], 10);
    } catch {
      return null;
    }
  }

  async removeRuntime(): Promise<void> {
    const result = await this.compose(['down', '--remove-orphans']);
    if (result.code !== 0) {
      throw fail('unexpected', 'compose_down_failed', 'could not remove runtime containers');
    }
  }
}

/** Poll readiness with a bound. Fails with `timeout` rather than waiting forever. */
export async function waitReady(
  runtime: Runtime,
  service: ServiceName,
  clock: Clock,
  timeoutMs = 120_000,
  intervalMs = 2000,
): Promise<void> {
  const deadline = clock.now().getTime() + timeoutMs;
  while (clock.now().getTime() <= deadline) {
    if (await runtime.ready(service)) {
      return;
    }
    await clock.sleep(intervalMs);
  }
  throw fail('timeout', 'not_ready', `${service} did not become ready within ${timeoutMs / 1000}s`);
}
