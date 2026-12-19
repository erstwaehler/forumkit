/**
 * FK-003D minimal telemetry canary through real services (local only, synthetic).
 *
 * Preconditions (all explicit, nothing is started here):
 *   1. `just o11y dev up`            FK-003C local stack (Collector on 127.0.0.1:24318, Tempo on 127.0.0.1:23200)
 *   2. `just dev-telemetry on`       per-worktree opt-in for the native runner
 *   3. `just dev core` (or `just dev`) native Core from FK-003B, started after step 2
 *
 * The canary makes one real BFF-SDK -> Core `GetServiceInfo` gRPC call with a freshly generated W3C trace ID, then
 * polls Tempo until Core's `grpc.server` span for that trace ID arrives through the authenticated Collector. It
 * sends no participant data: the only request is the empty GetServiceInfo message, and the trace ID is random.
 * It prints one JSON result line and exits 0 only if the span arrived with the expected service and RPC attributes.
 */
import { Effect } from 'effect';
import { closeCoreServiceClients, getCoreServiceInfo } from '../../packages/sdk/src/core.server';

const root = `${import.meta.dir}/../..`;
const tempo = `http://127.0.0.1:${Bun.env['O11Y_PORT_TEMPO'] ?? '23200'}`;
const deadlineMs = Number(Bun.env['CANARY_TIMEOUT_MS'] ?? '60000');

type Url = { name?: string; local: string; port: number };
type Status = { state: string; sessions: { urls: Url[] }[] };

function coreGrpcEndpoint(): string {
  const result = Bun.spawnSync([`${root}/scripts/local-dev/run`, 'status'], {
    cwd: root,
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error('native runner status failed');
  const status = JSON.parse(result.stdout.toString().trim().split('\n').pop() ?? '') as Status;
  const core = status.sessions.flatMap((s) => s.urls).filter((u) => u.name === 'core');
  if (status.state !== 'running' || core.length === 0)
    throw new Error('native Core is not running in this worktree; run `just dev core`');
  return `127.0.0.1:${(core[0] as Url).port}`;
}

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

type OtlpValue = { stringValue?: string };
type OtlpAttribute = { key: string; value: OtlpValue };
type TempoTrace = {
  batches?: {
    resource?: { attributes?: OtlpAttribute[] };
    scopeSpans?: { spans?: { name: string; attributes?: OtlpAttribute[] }[] }[];
  }[];
};

const attr = (attributes: OtlpAttribute[] | undefined, key: string) =>
  attributes?.find((a) => a.key === key)?.value.stringValue;

async function waitForTrace(traceId: string) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    const response = await fetch(`${tempo}/api/traces/${traceId}`).catch(() => undefined);
    if (response?.ok) {
      const trace = (await response.json()) as TempoTrace;
      for (const batch of trace.batches ?? []) {
        const service = attr(batch.resource?.attributes, 'service.name');
        for (const span of (batch.scopeSpans ?? []).flatMap((s) => s.spans ?? [])) {
          if (service === 'forumkit-core' && span.name === 'grpc.server') {
            return {
              service,
              span: span.name,
              rpcService: attr(span.attributes, 'rpc.service'),
              rpcMethod: attr(span.attributes, 'rpc.method'),
              attributeKeys: (span.attributes ?? []).map((a) => a.key).sort(),
            };
          }
        }
      }
    }
    await Bun.sleep(2000);
  }
  return undefined;
}

const traceId = hex(16);
const started = Date.now();
Bun.env['CORE_GRPC_URL'] = coreGrpcEndpoint();
const reply = await Effect.runPromise(
  getCoreServiceInfo({ traceparent: `00-${traceId}-${hex(8)}-01` }).pipe(
    Effect.ensuring(closeCoreServiceClients().pipe(Effect.ignore)),
  ),
);
const span = await waitForTrace(traceId);
const ok =
  reply.serviceName === 'forumkit-core' &&
  span !== undefined &&
  span.rpcMethod === 'GetServiceInfo' &&
  span.attributeKeys.every((k) => /^(rpc|otel|code|thread|busy_ns|idle_ns|target)[._]/.test(k));
console.log(
  JSON.stringify({
    canary: 'forumkit-telemetry/v1',
    ok,
    traceId,
    core: { serviceName: reply.serviceName, environment: reply.environment },
    span: span ?? null,
    latencyMs: Date.now() - started,
  }),
);
process.exit(ok ? 0 : 1);
