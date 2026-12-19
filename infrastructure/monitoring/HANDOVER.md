# FK-003C handover: self-hosted observability runtime and recovery

Status: implemented and verified **locally** (rootless Podman, amd64, synthetic data only). Nothing was provisioned in or sent to AWS. **Not production-ready**:
production needs approved real infrastructure, a real restore drill and data-controller approval of retention. Not merged, pushed or deployed.

## What was built

| Area | Files |
| --- | --- |
| Pinned stack (Collector 0.166.0, Prometheus 3.16.0, Loki 3.7.11, Tempo 3.1.1, Grafana 13.3.2, Alertmanager 0.35.0, index digests) | `infrastructure/observability/versions.env`, `SOURCES.md` |
| Local stack with per-component profiles, loopback ports, bounded memory | `infrastructure/observability/compose/compose.yml`, `compose.podman.yml` |
| Production host assets (digest-pinned overlay, optional mTLS overlay, systemd unit with desired-mode start guard, user-data template, IAM template) | `compose/compose.host.yml`, `compose.host-mtls.yml`, `host/**` |
| Configuration (auth/TLS ingestion, allow-list redaction, persistent queues, S3-or-filesystem Loki/Tempo, limits, provisioning) | `infrastructure/observability/config/**` |
| Alert rules (35: 27 stack health, 3 application alerts + 5 recording rules) with promtool tests; dormant templates for uninstrumented signals | `config/prometheus/rules/`, `tests/rules/*.test.yml`, `pending/` |
| Dashboards (app overview, observability health, coverage/gaps) | `config/grafana/dashboards/`, `tests/rules/check-dashboards.sh`, `METRICS.md` |
| Lifecycle CLI (Bun + Effect): up, down, backup, freeze, restore, cutover, recover, status, retire; local lock/fencing, journal, versioned write-once archive adapter (local) and S3 adapter (aws CLI, writes disabled) | `scripts/o11y/src/**`, `justfiles/o11y.just` |
| Tests and drill | `scripts/o11y/test/**` (55 tests), `scripts/o11y/validate.sh`, `scripts/o11y/src/drill.ts` |
| Docs | `infrastructure/monitoring/{README,LOCAL,RUNBOOK,CONTRACT,COST-AND-RETENTION,ALERT-ROUTING,HANDOVER}.md` |
| Evidence | `infrastructure/monitoring/evidence/backup-manifest.sample.json`, `drill-evidence.json` |

Only `infrastructure/monitoring/**`, `infrastructure/observability/**`, `scripts/o11y/**` and `justfiles/o11y.just` were changed. No OpenTofu, root `Justfile`, service, `.gitignore` or `docs/` edit.

## Commands run and actual results

| Command | Result |
| --- | --- |
| `bun test scripts/o11y/test` | 55 pass, 0 fail, 370 assertions |
| `bun run lint` (root, includes `scripts/o11y`) | clean |
| `bun run typecheck` (root, includes `scripts/tsconfig.json`) | clean |
| `scripts/o11y/validate.sh` | 13/13 ok: Collector local/host-TLS/mTLS-overlay (`otelcol validate`), Loki fs + s3 (`-verify-config`), Tempo local + s3 (`-config.verify`), `promtool check config/rules`, `promtool test rules` (both suites), `amtool check-config`, Grafana provisioning + dashboard JSON, `compose config` |
| `tests/rules/check-dashboards.sh` against the live stack | dashboard JSON ok, Grafana lists all 3, no provisioning errors, 34 dashboard queries accepted by Prometheus |
| Live rules | 35/35 rules loaded `health=ok`, none firing |
| `just --justfile justfiles/o11y.just dev status --dry-run`, `prod ... --dry-run` | plan JSON printed; prod mutations without `--dry-run` exit 3/6 and make no AWS call |
| `just ... drill` (real containers, ~13 min) | passed end to end (below) |

The `just check` aggregate (`cargo` steps) was not rerun: no Rust/proto files changed.

## Backup/restore drill (synthetic data, local filesystem archive standing in for versioned S3)

Seeded: real historical TSDB blocks (26 h → 4 h ago, created with the pinned `promtool tsdb create-blocks-from openmetrics`), live scrapes (WAL/head resident), 3+1 traces and 40 log lines through the **authenticated Collector**, an Alertmanager silence, and a unique drill trace submitted after the operation held the lock and before intake closed.

Results (`evidence/drill-evidence.json`):
- Ingestion boundary: no token → **401**, wrong token → **401**, malformed body → **400**. A trace carrying generated e-mail/participant/body/authorization attributes reached Tempo with **zero** leaked markers (allow-list redaction).
- `backup`: 121.6 s wall time (includes the mandated 35 s Tempo drain, flush, 7 asset archives, re-download/re-hash of every asset, manifest read-back, restart). Telemetry gap (Collector stop → completion) upper bound **75 s**; Loki flush ok; no deferred Tempo block completions in the evidenced run.
- Manifest sample: `evidence/backup-manifest.sample.json` (sealed digest `8d7a8c29…6415f`; the sample was re-sealed after removing a local path from `storage.archive`). It records the environment, backup/operation IDs, timestamps, pinned image digests, config revision, per-component archive key/version/size/SHA-256, per-file inventories, WAL/queue file lists (Prometheus `wal` + `chunks_head`, Loki `wal`, Tempo live-store + WAL, Collector queue), object inventories, baseline probes and the completion marker. Not recorded in FK-003C: EC2 instance/volume IDs and snapshot IDs (no host).
- `restore` into separate scratch storage and an **isolated** stack (own project, ports, scratch data, restored config revision, no Collector, Tempo object directory empty so traces can only come from the archived live-store WAL/local blocks): **78.3 s**, all 23 checks passed: every asset SHA-256, extracted file inventory vs manifest (WAL-aware), object staging, `promtool tsdb list`, Grafana `integrity_check`, readiness, and replay of 11 baseline probes (3 PromQL queries at a fixed historical instant incl. WAL-resident samples, rule set, Loki lines, 4 Tempo traces incl. the drill trace, 3 dashboards by uid/version/panel hash, Alertmanager silences).
- Negative check on the real archive: a silently corrupted object was refused (`asset_checksum`); live data untouched.
- `freeze` 76.5 s (verified manifest first, then runtime removed, data kept); `up` after freeze 43.4 s from retained state; `down` 76.3 s. Peak memory of both stacks together was about 2.2 GB.
- Measured against goals: these are **local** numbers on tiny data; they do not establish the production RPO/RTO. Proposed goals (to confirm): RPO = last verified backup + telemetry gap (≈ minutes for the gap, bounded by backup cadence); RTO = host start + restore verification (minutes for small data; unmeasured at scale). Single host: recoverable, not HA.

### Findings that changed the design (all recorded in code, tests and docs)
1. The Collector's `prometheusremotewrite` exporter has **no persistent queue**; metrics now go to Prometheus' native OTLP receiver so the file-backed queue guarantee holds.
2. Tempo 3.1.1 exits 0 on SIGTERM but logs `context canceled` if a block completion is in flight (the block stays in the WAL and replays). The drain now waits for `tempo_live_store_complete_queue_length == 0`, treats cancellations as *deferred* (counted in the manifest) and still aborts on other error-level lines. Backend-worker/scheduler idle noise (`no jobs found`, `nil job received`) is classified benign.
3. Loki loads only the first `-config.file` (comma lists do not merge): single file with environment expansion.
4. Redaction patterns must not match `service.name` (an over-broad `name` pattern masked it); fixed and covered.
5. Grafana 13 takes ~1.5 min on first start; readiness waits and a bounded probe retry (300 s) absorb this. `promtool tsdb list` needs a writable mount (it creates a sandbox dir): it runs on the scratch copy only.
6. Harness bug found by the drill (not a restore defect): the Grafana password was read before it existed; now read lazily.

## What the tests prove (and do not)

Covered with fakes (deterministic, no containers): partial upload, corrupt archive object, corrupt/truncated manifest, wrong environment, incompatible version/digest, pinned-digest mismatch, failed probe, unclean Tempo stop, failed recovery (`recovery_required`, lock kept, other mutations refused), stale/fenced execution, takeover refused while the writer may be alive, `recover`, resume with a restarted writer, `up` never overwriting state or secrets, `down` failure restoring the stack, cutover rollback preconditions, retention policy (7/4/3, last-known-good never retired, no race with an in-progress backup because it needs the lock), S3 adapter requests (write-once, SSE-KMS, SHA-256, account check, writes disabled by default), static exposure/auth/privacy/pinning checks. In every failure case **no manifest is published, the runtime is not removed and no cutover is allowed**.
Not exercised against real containers: the resume path, takeover/`recover` after a crash, and retention deletion.

## Gaps, limitations and risks

- **No AWS**: S3 adapter, KMS, SSM, IAM, EBS, security groups, the cloud lock and `start-guard` are unexecuted designs. S3 object staging (server-side copy by version ID) and the S3 object source (`list-object-versions` + checksum) are only partially implemented (parser tested); restore of an S3-backed manifest returns `stage_unsupported`. Prod CLI execution is intentionally plan-only.
- **Lock contract** with FK-003A is a proposal; nested-freeze lock inheritance exists in the library but has no CLI flag. Manifest host/volume/snapshot fields are empty until a host exists, so Cloud's "adopt a completed freeze" check cannot run yet.
- **Lambda telemetry is unresolved**: Lambda runs outside the VPC. No private/authenticated bridge exists; nothing implies one works. Options to review: VPC-attached Lambda to the private Collector, or an authenticated export through an approved relay. No public unauthenticated OTLP endpoint was created.
- **Instrumentation gaps** (see `METRICS.md`, coverage dashboard): only Core's `forumkit_rpc_request_duration_seconds{service,method}` exists; Core has not been run against this stack; the Bun BFF emits no spans; there is no gRPC status/error metric, DB pool, SQS/DLQ, solver duration, SES, check-in, ECS/ASG/Aurora metric. Those panels/alerts are explicit pending templates, not dashboards.
- **Host-level visibility**: no node exporter; EBS/CPU/instance status need native AWS alarms. A stack cannot alert on its own host being down.
- **Not tested**: Docker (only rootless Podman), arm64/Graviton (images are multi-arch but only amd64 ran), TLS/mTLS listeners at runtime (configs validated, not served), Core's OTLP exporter presenting client certs, Tempo 3.1.2.
- **Security**: ingestion uses one shared bearer token (rotation owned by A/Secrets Manager); local tokens/passwords are generated, git-ignored and mode 0644 (needed for the container user; local only). The Collector scrape path to Core requires one SG rule; `/metrics` shares a listener with `/livez`/`/readyz`. Allow-list redaction depends on the allow-list staying minimal (a test pins it).
- **Cost**: EBS, snapshots, S3 versions retained by live manifests, KMS and secrets keep billing while frozen; cross-AZ transfer is a deliberate trade-off. No dollar estimate (see `COST-AND-RETENTION.md`).
- Retention (30 d / 14 d / 93 d, 7/4/3) needs data-controller approval.

## Integration instructions

1. Root `Justfile` (later integration): add `mod o11y 'justfiles/o11y.just'`; then `just o11y dev up|down|backup|freeze|restore|status` works unchanged. Optionally add `just o11y validate`/`test` to CI.
2. FK-003A: consume `CONTRACT.md` (SG rules, SSM names, IAM/S3/KMS/EBS requirements, exit codes, lock contract); render `host/user-data.sh.tpl`; deliver the release tarball and compose digests; publish `collector_endpoint`.
3. FK-003B/apps: use `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:24318` plus `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <token>`; keep services starting when the endpoint is down. Not required by `just dev`.
4. Docs outside this task's ownership that should link here at integration: `docs/architecture/fk-003.md` and ADR 0012 (mark the findings above), `docs/operations/local-development.md`.

## Next milestones
1. Decide the Lambda bridge. 2. Agree the lock/fence CLI with A and implement S3 object staging + inventory; add CLI flags for nested freeze. 3. Run Core against the stack, verify real metric names and add gRPC status/DB/queue instrumentation (service owners). 4. After A provisions a **development** account: one real backup + restore drill on EC2/EBS/S3 (measure RPO/RTO, TLS/mTLS, Graviton), then adopt-a-freeze testing with Cloud. 5. Controller approval of retention; alert routing review. 6. Quarterly and pre-event drills; only then consider production.
