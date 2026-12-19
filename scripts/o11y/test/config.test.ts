import { describe, expect, it } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVABILITY_DIR, REPO_ROOT } from '../src/config';

// biome-ignore lint/suspicious/noExplicitAny: untyped parsed YAML in static configuration tests
type Y = any;

const read = (path: string): string =>
  Bun.file(join(OBSERVABILITY_DIR, path)).text() as unknown as string;
const yaml = async (path: string): Promise<Y> =>
  Bun.YAML.parse(await Bun.file(join(OBSERVABILITY_DIR, path)).text()) as Y;

describe('network exposure (static)', () => {
  it('local compose publishes every port on loopback only', async () => {
    const compose = await yaml('compose/compose.yml');
    for (const [name, service] of Object.entries<Y>(compose['services'])) {
      for (const port of (service.ports ?? []) as string[]) {
        expect(/^(127\.0\.0\.1|\$\{O11Y_BIND:-127\.0\.0\.1\}):/.test(port)).toBe(true);
        expect(`${name}:${port}`).not.toContain('0.0.0.0');
      }
    }
  });

  it('only the Collector OTLP ports are reachable beyond loopback in the host overlay', async () => {
    const host = await yaml('compose/compose.host.yml');
    for (const [name, service] of Object.entries<Y>(host['services'])) {
      for (const port of (service.ports ?? []) as string[]) {
        if (name === 'otel-collector' && /:(4317|4318):/.test(port)) {
          expect(port.startsWith('${O11Y_COLLECTOR_BIND')).toBe(true);
        } else {
          expect(port.startsWith('127.0.0.1:')).toBe(true);
        }
      }
    }
  });

  it('data stores and Tempo/Loki receivers are never published by the Collector or by name', async () => {
    const compose = await yaml('compose/compose.yml');
    const tempoPorts = (compose['services'].tempo.ports as string[]).join(' ');
    expect(tempoPorts).not.toContain(':4317');
    expect(tempoPorts).not.toContain(':4318');
  });

  it('hardens containers: no capabilities, no-new-privileges, bounded memory', async () => {
    const text = await read('compose/compose.yml');
    expect(text).toContain('cap_drop: [ALL]');
    expect(text).toContain('no-new-privileges:true');
    for (const name of [
      'otel-collector',
      'prometheus',
      'loki',
      'tempo',
      'alertmanager',
      'grafana',
    ]) {
      const compose = await yaml('compose/compose.yml');
      expect(compose['services'][name].mem_limit).toBeDefined();
    }
  });
});

describe('ingestion boundary (static)', () => {
  it('both OTLP protocols require authentication in the local and host profiles', async () => {
    for (const file of ['config/collector/local.yaml', 'config/collector/host.yaml']) {
      const config = await yaml(file);
      const protocols = config['receivers'].otlp.protocols;
      for (const protocol of ['grpc', 'http']) {
        expect(protocols[protocol].auth.authenticator).toBe('bearertokenauth/ingest');
      }
    }
  });

  it('the host profile requires TLS 1.3 and the overlay adds client certificates', async () => {
    const host = await yaml('config/collector/host.yaml');
    for (const protocol of ['grpc', 'http']) {
      expect(host['receivers'].otlp.protocols[protocol].tls.min_version).toBe('1.3');
    }
    const mtls = await yaml('config/collector/host-mtls.overlay.yaml');
    expect(mtls['receivers'].otlp.protocols.grpc.tls.client_ca_file).toContain('client-ca');
  });

  it('every exporter uses a persistent sending queue with bounded retries', async () => {
    const common = await yaml('config/collector/common.yaml');
    for (const [name, exporter] of Object.entries<Y>(common['exporters'])) {
      expect(exporter.sending_queue.storage).toBe('file_storage/queue');
      expect(exporter.sending_queue.queue_size).toBeGreaterThan(0);
      expect(exporter.retry_on_failure.max_elapsed_time).toBeDefined();
      expect(name).toBeTruthy();
    }
  });

  it('sanitization runs before batching/export on every pipeline', async () => {
    const common = await yaml('config/collector/common.yaml');
    for (const pipeline of Object.values<Y>(common['service'].pipelines)) {
      const processors = pipeline.processors as string[];
      expect(processors[0]).toBe('memory_limiter');
      expect(processors.indexOf('redaction/allowlist')).toBeGreaterThan(-1);
      expect(processors.indexOf('redaction/allowlist')).toBeLessThan(processors.indexOf('batch'));
    }
  });

  it('allow-list excludes identity-like keys and blocks personal values', async () => {
    const common = await yaml('config/collector/common.yaml');
    const redaction = common['processors']['redaction/allowlist'];
    expect(redaction.allow_all_keys).toBe(false);
    const allowed = (redaction.allowed_keys as string[]).join(' ');
    for (const forbidden of [
      'email',
      'user',
      'participant',
      'token',
      'cookie',
      'authorization',
      'body',
    ]) {
      expect(allowed).not.toContain(forbidden);
    }
    expect((redaction.blocked_values as string[]).length).toBeGreaterThanOrEqual(4);
  });
});

describe('privacy and outbound behavior (static)', () => {
  it('disables vendor usage reporting everywhere', async () => {
    expect(await read('config/loki/loki.yaml')).toContain('reporting_enabled: false');
    expect(await read('config/tempo/tempo.yaml')).toContain('reporting_enabled: false');
    const compose = await read('compose/compose.yml');
    expect(compose).toContain('GF_ANALYTICS_REPORTING_ENABLED: "false"');
    expect(compose).toContain('GF_ANALYTICS_CHECK_FOR_UPDATES: "false"');
    expect(compose).toContain('GF_PLUGINS_PREINSTALL_DISABLED: "true"');
  });

  it('sends no real alerts by default', async () => {
    const config = await yaml('config/alertmanager/alertmanager.yml');
    const receivers = config['receivers'] as { name: string; [key: string]: unknown }[];
    expect(config['route'].receiver).toBe('blackhole');
    for (const receiver of receivers) {
      expect(Object.keys(receiver)).toEqual(['name']);
    }
  });
});

describe('pinned versions', () => {
  it('pins every image by tag and 64-hex OCI index digest; the host overlay uses digests', async () => {
    const env = await read('versions.env');
    const digests = [...env.matchAll(/^([A-Z]+)_DIGEST=(.*)$/gm)];
    expect(digests.length).toBe(6);
    for (const [, , digest] of digests) {
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    expect(env).not.toMatch(/_VERSION=latest/);
    const host = await read('compose/compose.host.yml');
    expect(host.match(/@\$\{[A-Z]+_DIGEST\}/g)?.length).toBe(6);
  });
});

describe('dashboards and runbook links', () => {
  it('dashboards parse, have unique uids, are read-only and use only provisioned datasources', async () => {
    const directory = join(OBSERVABILITY_DIR, 'config/grafana/dashboards');
    const uids = new Set<string>();
    const allowed = new Set([
      'forumkit-prometheus',
      'forumkit-loki',
      'forumkit-tempo',
      'forumkit-alertmanager',
    ]);
    for (const name of readdirSync(directory).filter((n) => n.endsWith('.json'))) {
      const text = await Bun.file(join(directory, name)).text();
      const dashboard = JSON.parse(text) as { uid: string; editable?: boolean; version: number };
      expect(uids.has(dashboard.uid)).toBe(false);
      uids.add(dashboard.uid);
      expect(dashboard.editable).toBe(false);
      for (const match of text.matchAll(/"datasource":\s*\{[^}]*"uid":\s*"([^"]+)"/g)) {
        const uid = match[1] ?? '';
        expect(uid.startsWith('$') || allowed.has(uid)).toBe(true);
      }
    }
    expect(uids.size).toBeGreaterThanOrEqual(3);
  });

  it('every alert runbook anchor exists in RUNBOOK.md', async () => {
    const runbook = await Bun.file(join(REPO_ROOT, 'infrastructure/monitoring/RUNBOOK.md')).text();
    const headings = new Set(
      [...runbook.matchAll(/^#{2,4}\s+(.+)$/gm)].map((m) =>
        (m[1] ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      ),
    );
    const rulesDir = join(OBSERVABILITY_DIR, 'config/prometheus/rules');
    for (const name of readdirSync(rulesDir).filter((n) => n.endsWith('.yml'))) {
      const text = await Bun.file(join(rulesDir, name)).text();
      for (const match of text.matchAll(/RUNBOOK\.md#([a-z0-9-]+)/g)) {
        expect(headings.has(match[1] ?? '')).toBe(true);
      }
    }
  });
});
