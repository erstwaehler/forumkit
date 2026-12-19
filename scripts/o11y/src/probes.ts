import type { Ports } from './config';
import { fail } from './errors';
import type { BaselineProbe } from './manifest';
import { canonicalJson, sha256Bytes } from './util';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ProbeConfig = {
  readonly ports: Ports;
  readonly fetch: FetchLike;
  readonly grafanaUser: string;
  readonly grafanaPassword: string;
  /** PromQL evaluated at a fixed historical instant, so before/after results are comparable. */
  readonly promql: readonly string[];
  /** LogQL selector for synthetic logs, e.g. {service_name="forumkit-synthetic"}. */
  readonly lokiSelector: string;
  readonly lokiWindowSeconds: number;
  readonly traceIds: readonly string[];
  readonly now: () => Date;
};

export type ProbeResult = { readonly name: string; readonly ok: boolean; readonly detail: string };

const loopback = (port: number): string => `http://127.0.0.1:${port}`;

async function getJson(
  config: ProbeConfig,
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const response = await config.fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw fail('integrity', 'probe_http', `probe request failed with HTTP ${response.status}`);
  }
  return response.json();
}

const basicAuth = (config: ProbeConfig): Record<string, string> => ({
  authorization: `Basic ${Buffer.from(`${config.grafanaUser}:${config.grafanaPassword}`).toString('base64')}`,
});

type PromResult = { metric: Record<string, string>; value?: [number, string] };

/** Pure normalizers so before/after comparisons are order-independent and free of timestamps. */
export function normalizeVector(result: readonly PromResult[]): [string, string][] {
  return result
    .map((r): [string, string] => [canonicalJson(r.metric), r.value?.[1] ?? ''])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

export function normalizeRules(data: {
  groups?: { name: string; rules: { name: string; query: string; type: string }[] }[];
}): string[] {
  return (data.groups ?? [])
    .flatMap((g) =>
      g.rules.map((r) => `${g.name}/${r.type}/${r.name}/${sha256Bytes(r.query).slice(0, 16)}`),
    )
    .sort();
}

export function normalizeLoki(data: { data?: { result?: { values: [string, string][] }[] } }): {
  count: number;
  digest: string;
} {
  const lines = (data.data?.result ?? [])
    .flatMap((s) => s.values.map(([ts, line]) => `${ts}:${line}`))
    .sort();
  return { count: lines.length, digest: sha256Bytes(lines.join('\n')) };
}

export function normalizeTrace(data: {
  batches?: { scopeSpans?: { spans?: { name: string; spanId: string }[] }[] }[];
  resourceSpans?: { scopeSpans?: { spans?: { name: string; spanId: string }[] }[] }[];
}): { span_count: number; digest: string } {
  const groups = data.batches ?? data.resourceSpans ?? [];
  const spans = groups.flatMap((b) => (b.scopeSpans ?? []).flatMap((s) => s.spans ?? []));
  return {
    span_count: spans.length,
    digest: sha256Bytes(
      spans
        .map((s) => `${s.name}:${s.spanId}`)
        .sort()
        .join('\n'),
    ),
  };
}

type Dashboard = { uid: string; title: string };

async function observe(
  config: ProbeConfig,
  probe: Pick<BaselineProbe, 'kind' | 'query'>,
): Promise<unknown> {
  switch (probe.kind) {
    case 'prometheus': {
      const { expr, time } = JSON.parse(probe.query) as { expr: string; time: number };
      const url = `${loopback(config.ports.prometheus)}/api/v1/query?query=${encodeURIComponent(expr)}&time=${time}`;
      const body = (await getJson(config, url)) as { data: { result: PromResult[] } };
      return normalizeVector(body.data.result);
    }
    case 'rules': {
      const body = (await getJson(config, `${loopback(config.ports.prometheus)}/api/v1/rules`)) as {
        data: Parameters<typeof normalizeRules>[0];
      };
      return normalizeRules(body.data);
    }
    case 'loki': {
      const { query, start, end } = JSON.parse(probe.query) as {
        query: string;
        start: string;
        end: string;
      };
      const url = `${loopback(config.ports.loki)}/loki/api/v1/query_range?query=${encodeURIComponent(query)}&start=${start}&end=${end}&limit=5000&direction=forward`;
      return normalizeLoki((await getJson(config, url)) as Parameters<typeof normalizeLoki>[0]);
    }
    case 'tempo-trace': {
      const body = await getJson(
        config,
        `${loopback(config.ports.tempo)}/api/traces/${probe.query}`,
      );
      return normalizeTrace(body as Parameters<typeof normalizeTrace>[0]);
    }
    case 'grafana-dashboards': {
      const base = loopback(config.ports.grafana);
      const auth = basicAuth(config);
      const found = (await getJson(config, `${base}/api/search?type=dash-db`, auth)) as Dashboard[];
      const rows: string[] = [];
      for (const dash of found.sort((a, b) => (a.uid < b.uid ? -1 : 1))) {
        const full = (await getJson(config, `${base}/api/dashboards/uid/${dash.uid}`, auth)) as {
          dashboard: { panels?: unknown; version?: number };
        };
        rows.push(
          `${dash.uid}:${full.dashboard.version ?? 0}:${sha256Bytes(canonicalJson(full.dashboard.panels ?? [])).slice(0, 16)}`,
        );
      }
      return rows;
    }
    case 'alertmanager': {
      const silences = (await getJson(
        config,
        `${loopback(config.ports.alertmanager)}/api/v2/silences`,
      )) as unknown[];
      return { silences: silences.length };
    }
  }
}

/** Record the query + result of every probe. Called while all services except the Collector run. */
export async function captureBaseline(config: ProbeConfig): Promise<BaselineProbe[]> {
  const evalTime = Math.floor(config.now().getTime() / 1000) - 60;
  const endNs = BigInt(config.now().getTime()) * 1_000_000n;
  const startNs = endNs - BigInt(config.lokiWindowSeconds) * 1_000_000_000n;
  const specs: Pick<BaselineProbe, 'name' | 'kind' | 'query'>[] = [
    ...config.promql.map((expr, index) => ({
      name: `prometheus-${index + 1}`,
      kind: 'prometheus' as const,
      query: JSON.stringify({ expr, time: evalTime }),
    })),
    { name: 'prometheus-rules', kind: 'rules', query: 'rules' },
    {
      name: 'loki-synthetic',
      kind: 'loki',
      query: JSON.stringify({
        query: config.lokiSelector,
        start: startNs.toString(),
        end: endNs.toString(),
      }),
    },
    ...config.traceIds.map((id) => ({
      name: `tempo-trace-${id.slice(0, 8)}`,
      kind: 'tempo-trace' as const,
      query: id,
    })),
    { name: 'grafana-dashboards', kind: 'grafana-dashboards', query: 'dashboards' },
    { name: 'alertmanager-silences', kind: 'alertmanager', query: 'silences' },
  ];
  const baseline: BaselineProbe[] = [];
  for (const spec of specs) {
    baseline.push({ ...spec, expected: await observe(config, spec) });
  }
  return baseline;
}

/** Content-free summary of how a result differs (sizes only, never values). */
export function describeMismatch(expected: unknown, actual: unknown): string {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return `expected ${expected.length} entries, got ${actual.length}`;
  }
  return 'values differ';
}

/** Re-run every recorded probe against the restored stack and compare with the recorded result. */
export async function runProbes(
  config: ProbeConfig,
  baseline: readonly BaselineProbe[],
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const probe of baseline) {
    try {
      const actual = await observe(config, probe);
      const ok = canonicalJson(actual) === canonicalJson(probe.expected);
      results.push({
        name: probe.name,
        ok,
        detail: ok
          ? 'matches baseline'
          : `differs from baseline (${describeMismatch(probe.expected, actual)})`,
      });
    } catch (error) {
      results.push({
        name: probe.name,
        ok: false,
        detail: error instanceof Error ? error.message : 'probe failed',
      });
    }
  }
  return results;
}
