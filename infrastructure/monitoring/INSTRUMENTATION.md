# Minimum service instrumentation for a dev canary

Status: **proposed**. This is a plan for the integration agent. No service code, Terraform or Collector config was changed to write it.

**Core was not run against this stack in FK-003C.** Everything about real Core metric names, labels, traces and scrape behaviour below is
read from source and is unverified at runtime. The only application-shaped signal that reached the stack is a *synthetic* histogram
sent by the drill, and the drill's other telemetry is also synthetic.

Evidence classes used throughout:

- **MEASURED**: observed on the pinned stack in this repo's drill or captures. Cited to a file.
- **IN CODE, UNVERIFIED**: the source does it; nobody ran it against this stack.
- **PENDING**: a dormant dashboard/alert template or catalog entry; no signal exists (`infrastructure/observability/pending/signals.yml`).

## 1. Signal inventory by evidence class

### (a) MEASURED (all synthetic)

| What was observed | Evidence |
| --- | --- |
| OTLP/HTTP (JSON body, `Authorization: Bearer`) to the Collector: no token → 401, wrong token → 401, malformed body → 400. | `infrastructure/monitoring/evidence/drill-evidence.json` → `ingestion_rejections`; sender in `scripts/o11y/src/synthetic.ts:74,105` |
| A trace carrying generated e-mail-, participant- and body-shaped attributes reached Tempo with none of them. | `drill-evidence.json` → `privacy_leaked_markers: []`; `scripts/o11y/src/drill.ts:121-139` |
| A synthetic OTLP histogram `forumkit_rpc_request_duration_seconds` with attributes `service`/`method` arrives in Prometheus as `_bucket{le}`, `_sum`, `_count` with labels `service`, `method`, `job`. | `infrastructure/observability/METRICS.md` "OTLP naming check" (2026-12-18) |
| Collector counters exist with these names: `otelcol_receiver_accepted_spans`, `otelcol_receiver_accepted_log_records`, `otelcol_receiver_refused_*`, `otelcol_exporter_queue_size`, `otelcol_exporter_queue_capacity`, `otelcol_exporter_sent_*`. | `infrastructure/observability/tests/rules/verified-metrics/metrics-otel-collector.txt` (35 lines) |
| `otelcol_receiver_accepted_metric_points` was **not** in that capture. | same file; `METRICS.md` marks it unverified |
| 35 alert/recording rules load `health=ok` and none fire on the idle drill stack; `promtool` unit tests use synthetic series only. | `config/prometheus/rules/*.yml`, `tests/rules/*.test.yml` |
| After a restore from the archive, 11 baseline probes matched, including 4 trace lookups, a Loki query, PromQL queries, dashboards and Alertmanager silences. | `drill-evidence.json` → `restore_report` (23 checks, `passed: true`) |

Nothing in this table came from Core, the BFF, Identity, Solver, Mailer or a Lambda.

### (b) IN CODE, UNVERIFIED AT RUNTIME

| Signal | Where | Note |
| --- | --- | --- |
| `forumkit_rpc_request_duration_seconds{service,method}` histogram, default buckets, observed only in `GetServiceInfo` with fixed labels `("core","GetServiceInfo")`. | `services/core/src/lib.rs:10-21`, `:57-59` | Prometheus text on Core's private HTTP listener. |
| Core `/metrics` endpoint. | `services/core/src/main.rs:93`, `:161-180` | Uses `prometheus::gather()`; the default registry's other families (for example `process_*`) are not confirmed. |
| Collector scrape job `forumkit-core`, file SD from `/etc/otelcol/targets/*.yml`, `sample_limit 5000`, `label_limit 20`, `label_value_length_limit 128`, keeps only `forumkit_.*|process_.*|up`. | `config/collector/common.yaml` (`receivers.prometheus/core`) | The target file is operator-written and empty by default. |
| Core `grpc.server` span with `rpc.system`, `rpc.service`, `rpc.method`; parent from incoming `traceparent`/`tracestate`. | `services/core/src/lib.rs:40-51` | The span has no status and no `rpc.grpc.status_code`. |
| Trace export over OTLP/HTTP to `<endpoint>/v1/traces` when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; no-op otherwise. Shared by Core, Solver, Mailer. | `crates/telemetry/src/lib.rs:17-38` | The `opentelemetry-otlp` 0.33.1 crate documents reading `OTEL_EXPORTER_OTLP_HEADERS` (`…/opentelemetry-otlp-0.33.1/src/lib.rs:231`); not exercised here. |
| JSON logs to stdout from every Rust service; event names like `core.started`, `core.database.connected`, `solver.started`, `mailer.started`. | `crates/telemetry/src/lib.rs:13-15`, `services/core/src/main.rs:45,53,121,132,157` | No OTLP log exporter is configured (`Cargo.toml:25` enables only the `trace` signal). **Nothing ships these logs to Loki today.** |
| BFF forwards `traceparent`/`tracestate` as gRPC metadata. | `apps/web/src/server/core.functions.ts:17-24`, `packages/sdk/src/core.server.ts:106-122` | The only BFF→Core call is the development status route, which returns `notFound` unless `APP_ENV=development` (`core.functions.ts:13-15`). |
| Identity prints JSON startup/stop events and exposes `/livez`, `/readyz`. | `services/identity/src/server.ts:51-62,89-101` | No metrics or spans. |

### (c) PENDING

Nine dormant entries in `pending/signals.yml` (all `pending-instrumentation`): ECS/ASG capacity, DB pool saturation, Aurora connections and lag,
SQS age/depth/DLQ, Solver job duration, SES delivery, check-in health, cost/host capacity, and **gRPC status and error rate**. The
dashboard `forumkit-coverage` shows them as text panels; the alert templates live in `pending/rules.template.yml` outside the Prometheus rule
glob. CloudWatch-named signals have **no ForumKit ingestion path**.

## 2. Preconditions for any service to reach the authenticated Collector

These block a canary independently of what each service measures. All are **needs integration** or **needs A**.

1. **Transport mismatch.** The host Collector requires TLS 1.3 plus a bearer token (`config/collector/host.yaml`). A's branch wires ECS tasks with only
   `OTEL_EXPORTER_OTLP_ENDPOINT` (`modules/application/main.tf:42`), and its interface-value validator admits only
   `http://collector.<zone>:4318` (`modules/interface-parameters/variables.tf`). No `OTEL_EXPORTER_OTLP_HEADERS` or token secret is injected. As written, traces would be refused or fail TLS. The local profile (`local.yaml`) needs only the token header.
2. **Core's exporter has no TLS support as built (measured).** `cargo tree --locked -p forumkit-telemetry -e normal,features` resolves
   `reqwest 0.13.5` with only the `blocking` feature, and no `rustls`, `native-tls`, `hyper-tls` or `openssl` crate appears anywhere in the graph
   (`Cargo.toml:25` sets `default-features = false` with `http-proto` + `reqwest-blocking-client`). Without a TLS backend `reqwest` cannot make an
   `https://` request, so Core cannot reach the host Collector (TLS 1.3) until a rustls feature is enabled. The change is one line in the workspace
   `Cargo.toml` (the `opentelemetry-otlp` crate offers `reqwest-rustls`) and belongs to the integration agent; it was **not made here**, and the
   resulting client has not been exercised against the Collector. Client certificates (mTLS overlay) are a further, separate question.
3. **Scrape target file.** `common.yaml` comments refer to `infrastructure/observability/host/README.md`, which does not exist. Something must write
   `/var/lib/forumkit-o11y/targets/core.yml` (the directory is created by `host/user-data.sh.tpl:25`) with Core's private address on 7070. A's rule `core_metrics` allows Collector → Core only on that port.
4. **Token distribution** for every pusher (BFF, Identity, any worker). Secret ARN only; never the value in config, logs or fixtures.

Local canary (no AWS): `just --justfile justfiles/o11y.just dev up`, then `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:24318` and
`OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <token from .data/dev/secrets/ingest-token>` for Core (see `CONTRACT.md`, FK-003B section).
Only run against a local instance the maintainers authorized.

## 3. Minimum set for the dev canary

Priority is to prove one end-to-end path with the fewest moving parts. Everything else is listed in section 5 as deferred.

| # | Addition | Service | Owner |
| --- | --- | --- | --- |
| 1 | Run Core against the local stack; confirm the scraped histogram names and labels (section 6, checks 1-3). **No code change.** | Core | integration agent |
| 2 | `forumkit_rpc_requests_total{service,method,grpc_code}` counter | Core | integration agent |
| 3 | `rpc.grpc.status_code` attribute and error status on the `grpc.server` span | Core | integration agent |
| 4 | Fix the transport mismatch (section 2, items 1-2) | A + integration | A / integration agent |
| 5 | Core-side job result metrics, only once a worker exists (`LAMBDA-TELEMETRY.md` section 4) | Core | integration agent |

Items 2 and 3 are the smallest change that makes the pending **gRPC status and error rate** signal real. Items 1 and 4 are needed to
measure anything about real services at all.

## 4. Per service

### Core (`services/core`, `crates/telemetry`, `crates/database`)

- **Exists:** (b) above: one histogram, one span, `/metrics`, JSON stdout logs, OTLP/HTTP trace export.
- **Add (canary):**
  - `forumkit_rpc_requests_total{service,method,grpc_code}` next to `rpc_duration()` in `services/core/src/lib.rs`. Prefer one tonic/tower layer around
    `CoreServiceServer` (built at `services/core/src/main.rs:74-76`) over per-handler code, so every new method is covered. Verify this approach when implementing; it was not prototyped.
  - On the `grpc.server` span (`lib.rs:43-48`), record `rpc.grpc.status_code` and mark the span as an error for the server-fault codes below. Never record `Status::message()`: the Collector deletes
    `exception.message` and `exception.stacktrace` but the service must not emit them (`config/collector/common.yaml`, `transform/drop-free-form`).
- **Add (deferred):** unlabelled DB pool gauges `forumkit_db_pool_size`, `forumkit_db_pool_idle`, `forumkit_db_pool_max` (no label means no allow-list change). The pool is created at `main.rs:51`; its implementation is in `crates/database`, which was not read for this document.
  Application logs to Loki need an OTLP log exporter (new dependency and a new `logs` feature in `Cargo.toml:25`) or another shipping path; undecided.
- **Label rules:** `service` and `method` come from static definitions (the current code hard-codes `core`, `GetServiceInfo`). `grpc_code` is one of the 17 values below. All three keys are already in the Collector allow-list.

### Web / BFF (`apps/web`, `packages/sdk`)

- **Exists:** trace-context forwarding only; no spans, no metrics. No production route calls Core yet.
- **Add (canary):** nothing. There is no production request path to measure, and ADR 0008 leaves the Bun-compatible exporter open.
- **Add (deferred, when real routes exist):** OTLP metric `http.server.request.duration` (the Collector's metric filter admits `http.server.*`) with only
  `http.request.method`, `http.route` (route **template**, never the raw path or query) and `http.response.status_code`, which are allow-listed. A small Effect-based OTLP/JSON sender using `fetch` is the lowest-dependency option because the Collector already accepted exactly that format in the drill (`scripts/o11y/src/synthetic.ts`). It must be a best-effort, bounded-timeout, no-retry call that never fails a request.
  Place under `apps/web/src/server/` and `packages/sdk/src/`. Owner: integration agent; decision needed because ADR 0009 requires Bun + Effect and ADR 0008 leaves the SDK open.

### Identity (`services/identity`)

- **Exists:** JSON events `identity.started`/`identity.stopped` (`server.ts:89-101`) and `/livez`, `/readyz` (`server.ts:51-62`). `/readyz` is not reachable from the Collector (only Core's 7070 is allowed).
- **Add (canary):** none. Identity is not part of the canary signals.
- **Add (deferred):** same `http.server.request.duration` shape as the BFF, pushed via OTLP. **Hard rule:** Identity URLs carry authentication material (OIDC callback `code`/`state`, session cookies). Record only a fixed route label such as `/api/auth/*`, never a path suffix or query string. Place around `auth.handler(request)` in `services/identity/src/server.ts:63-73`.

### Solver (`services/solver`)

- **Exists:** gRPC server; `solve` always returns `Status::unimplemented` (`main.rs:42-52`); only `solver.started` is logged (`main.rs:75`). `forumkit_telemetry::init` is called (`main.rs:61`) but no span is created in a handler.
- **Add (canary):** none; there is no algorithm to measure.
- **Add (deferred):** the shared gRPC counter/histogram (same names as Core with `service="solver"`), plus a solve-duration histogram once an algorithm is selected. No participant counts, input sizes or preference-derived values as labels. If a size class is wanted, bucket it coarsely and put it through the privacy review first. The Solver stays independent of Identity.

### Mailer (`services/mailer`)

- **Exists:** gRPC server, Mailpit only; production start is impossible (`docs/architecture/overview.md`). Handles `recipient_address`, `subject`, `text_body` (`main.rs:43-48,87-102`). Only `mailer.started` is logged (`main.rs:125`).
- **Add (canary):** none.
- **Add (deferred):** `forumkit_mail_submissions_total{status}` with `status` in `ok|invalid|unavailable`. Never record recipient, subject, body, template ID or `job_id`, and never put the SMTP response text (which `deliver` returns as `local_sink_id`, `main.rs:65`) into telemetry.

### Lambda workers

No function exists (A's `jobs.md`). See `LAMBDA-TELEMETRY.md`: for the canary, workers return `outcome` and `duration_ms` in their result and Core records `forumkit_job_results_total{queue,status}` and `forumkit_job_duration_seconds{queue}`.

## 5. gRPC status taxonomy and cardinality limits (proposed)

`grpc_code` values (snake_case of the 17 canonical gRPC codes): `ok`, `cancelled`, `unknown`, `invalid_argument`, `deadline_exceeded`, `not_found`,
`already_exists`, `permission_denied`, `resource_exhausted`, `failed_precondition`, `aborted`, `out_of_range`, `unimplemented`, `internal`,
`unavailable`, `data_loss`, `unauthenticated`.

- **Server-fault set** for a future error-rate alert (thresholds pending, per `signals.yml` `blocked_by`): `unknown`, `deadline_exceeded`, `internal`, `unavailable`, `data_loss`.
  The others are caller- or policy-caused and must not page.
- **Series bound:** counter series ≤ services × methods × 17. Keep each service instance under about 500 total series (the scrape job caps at `sample_limit: 5000`; leave room for the histogram's 14 series per method and runtime series).
- **No new label keys.** Every label above is already allowed: `service`, `method`, `grpc_code`, `queue`, `status`, `le`. Adding a key needs a change to the Collector allow-list and a privacy review; do not do it for the canary.
- **Forbidden as labels or attributes:** any ID (user, participant, session, job, event), name, e-mail, token, URL path suffix, query string, SQL text, free-form error text, and any UUID-shaped value (the Collector masks UUIDs in `blocked_values`, so they would also be unusable).

## 6. Acceptance checks for the integration agent

Run only against a local or authorized dev target. No load tests against public or production systems.

1. **Names.** With `just --justfile justfiles/o11y.just dev up` and Core running with its HTTP port in `.data/dev/targets/core.yml`, call `GetServiceInfo` once, wait two scrape intervals (15 s each), then:
   `curl -s 127.0.0.1:29090/api/v1/label/__name__/values | grep forumkit_rpc` should list `forumkit_rpc_request_duration_seconds_bucket|_sum|_count` (and `forumkit_rpc_requests_total` after item 2; the exact suffix after scrape→OTLP→Prometheus conversion is unverified, so record what you see in `METRICS.md`).
2. **Labels.** `count by (service, method, job) (forumkit_rpc_request_duration_seconds_count)` returns `service="core", method="GetServiceInfo", job="forumkit-core"`. No other label keys.
3. **Rules.** `service_method:forumkit_rpc_request_duration_seconds:p95_5m` returns a sample; `ForumKitRpcMetricsMissing` is not firing.
4. **Error taxonomy.** Induce `unimplemented` or `invalid_argument` through a synthetic request to a local Core/Solver; `sum by (grpc_code) (increase(forumkit_rpc_requests_total[5m]))` shows the code. `count(forumkit_rpc_requests_total) < 100`.
5. **Trace.** Send a request with a synthetic `traceparent`; query Tempo (`127.0.0.1:23200/api/traces/<trace-id>`): the `forumkit-core` span has `rpc.method`, `rpc.grpc.status_code`, and no other attributes that look free-form.
6. **Auth.** Same request without the bearer header is refused (401); with a wrong token also 401.
7. **Dashboards.** `infrastructure/observability/tests/rules/check-dashboards.sh` still reports all queries accepted, and the `forumkit-coverage` pending panels are updated for any signal that became measured (edit `pending/signals.yml` and the panel text together).
8. **Fail-open.** Stop the Collector; Core keeps serving and its readiness stays green (exporters must not block startup, per ADR 0008).

## 7. Privacy checklist (every change in this document)

- [ ] No names, e-mail addresses, tokens, cookies, session or participant IDs, discussion preferences, or political-affiliation data in any metric, span, log, label or fixture.
- [ ] Only closed-enum label values and static route/method names; no value derived from a request body, header (except `traceparent`/`tracestate`), query or path parameter.
- [ ] `Status::message()`, exception text, SQL and SMTP response text never exported.
- [ ] Mailer: recipient, subject, body, template and job IDs never recorded. Solver: no participant-derived counts or sizes without review. Identity: route templates only.
- [ ] Fixtures use generated synthetic values; run the drill's unsafe-attribute probe (`drill.ts:121-139`) against any new sender and confirm `privacy_leaked_markers` stays empty.
- [ ] Screenshots of Grafana/Tempo/Loki for tickets contain no real data (synthetic only).
- [ ] Any new label key or attribute is added to the Collector allow-list in a reviewed change, not silently.

## 8. Not done / unverified

- Core, BFF, Identity, Solver, Mailer and Lambda were never run against the stack.
- Whether Core's exporter honours `OTEL_EXPORTER_OTLP_HEADERS` at runtime, and whether the lockfile means no HTTPS support.
- Series names after the scrape→OTLP→Prometheus path for counters (only the pushed histogram was measured).
- The tower-layer approach for the status counter and the DB pool gauges.
- Whether `process_*` families appear from Core's default registry.
- Anything about arm64 images at runtime, TLS/mTLS listeners at runtime, or any AWS behaviour.
