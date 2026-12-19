# Observability operator runbook

Status: written for the FK-003C implementation. Production procedures have **not** been executed against real infrastructure; every
step below that touches AWS is a plan until the approved infrastructure exists and a restore drill has passed. Commands shown with
`dev` run locally today; the `prod` forms are plan-only (`--dry-run`) in this milestone.

Commands (see [CONTRACT.md](CONTRACT.md) for exit codes):

```sh
just o11y dev up | down | backup | freeze | recover | status
just o11y dev restore --manifest <backup-id> [--expect-sha256 <digest>] [--restore-id <id>]
just o11y dev cutover --restore-id <id>        # swap a *passed* restore into place (dev only)
just o11y dev retire [--apply]                 # retention plan (dry run by default)
just o11y prod <command> --dry-run --operation-id <id>   # prints the plan; no AWS access in FK-003C
```

Until the root Justfile imports the module, use `just --justfile justfiles/o11y.just ...`.

## Rules that never bend

1. Never delete or overwrite the last known-good manifest or its assets. Retention only retires an expired manifest after a newer
   verified one exists.
2. Never reopen intake or remove a runtime by hand during an incomplete `backup`/`freeze`. Use `recover` (or resume the same operation).
3. A restore is verified in an isolated stack first. Cut over only a `restore-report.json` with `"passed": true`.
4. Do not copy telemetry between environments. Dev and prod have separate accounts, buckets, keys and archive prefixes; a manifest from
   another environment is refused.
5. No participant data, tokens or credentials in any telemetry, label, ticket or screenshot.

## Normal operation

- `up` is idempotent: it starts missing services against existing data and never restores, formats or overwrites state.
- `status` is read-only and works during a mutation. It shows services, the lock, the last backup age, data sizes and what still costs money.
- `backup` interrupts ingestion briefly: the Collector stops first, so telemetry sent in that window is the **gap** (see below).
  `freeze` takes the same verified backup and then removes the runtime without reopening intake. `down` stops the runtime and keeps data
  without making an archive.

## Alert anchors

### stack-target-down
A scrape target (`up == 0`) is down: Prometheus, Collector, Loki, Tempo, Alertmanager or Grafana.
1. `just o11y dev status` — is the service stopped, or is a lifecycle operation holding the lock (`in_progress_operation`)? Planned
   stops during `backup`/`down` are expected; the alert pages only when no operation is running.
2. `podman|docker logs <project>-<service>-1 --tail 100` (SSM session on the host in production). Logs are structured and contain no
   payloads; do not paste them into tickets without checking.
3. If a mutation failed midway, run `just o11y <env> recover` (exit 7 `recovery_required` means intake stays closed and the lock is held).

### collector-queue
The Collector's persistent sending queue is filling or exports fail (`otelcol_exporter_queue_size / queue_capacity`).
1. Identify the failing exporter label (`otlp_grpc/tempo`, `otlp_http/loki`, `otlp_http/prometheus`) and check that backend's readiness.
2. Queue capacity is 2000 per exporter, retry window 120 s; beyond that the Collector drops data and the memory limiter may refuse input
   (`otelcol_receiver_refused_*`). Restore the backend first; do not enlarge queues to hide an outage.
3. The queue is on the data volume (`data/collector`) and is archived by `backup`/`freeze`, so a stop never discards accepted data.

### disk-and-retention
Prometheus storage nears its 8 GB cap or retention (30 d) is dropping data early; Loki/Tempo WAL or disk pressure.
1. `just o11y dev status` shows bytes per data role. Prometheus drops the oldest blocks at `--storage.tsdb.retention.size`.
2. Reduce cardinality at the source (see [METRICS.md](../observability/METRICS.md)) rather than raising retention. Retention changes need the
   data-controller review described in [COST-AND-RETENTION.md](COST-AND-RETENTION.md).
3. EBS capacity/IOPS and host CPU are **not** measured by this stack (no node exporter): use native AWS alarms.

### application-latency
`ForumKitRpcLatencyP95High`: p95 of `forumkit_rpc_request_duration_seconds` is high for a service/method.
Use the app-overview dashboard, then the Tempo panel to find slow traces. Only Core emits this metric today; the BFF has no spans.

### telemetry-gap
`ForumKitRpcMetricsMissing`/`NoTraffic` or ingest stopped. First rule out a planned gap: `backup`, `freeze` and `down` close intake
(`consistency.telemetry_gap.from` in the manifest; the end is the restart time in the operation journal). Otherwise check Collector
auth/TLS (producers get 401 on a wrong token) and the producer's `OTEL_EXPORTER_OTLP_*` settings.

## Backup and freeze

1. `status` — the stack must be fully running (or cleanly stopped by a prior `down`/`freeze`). A mixed state is refused (exit 3).
2. `backup` (or `freeze`): lock → close intake (Collector stop, time recorded) → Loki flush → baseline probes → wait
   `max_trace_live + flush_check_period` (35 s) from the Collector stop → Tempo clean stop → stop Grafana, Alertmanager, Loki, Prometheus →
   inventory → archive → upload (checksum-addressed, resumable) → re-download and re-hash every asset → publish the write-once manifest →
   read it back → restart (backup) or remove runtime (freeze).
3. Any failure after intake closes runs recovery under the same lock: services restart, readiness is checked, the operation becomes
   `aborted`. If recovery itself fails the operation is `recovery_required` (exit 7) and **nothing else may run** until `recover` succeeds.
4. Interrupted by a crash? The lock stays. `recover` fences the dead controller (it refuses while the previous writer might be alive),
   restarts the stack and settles the operation. To *continue* a freeze instead, rerun `freeze --operation-id <same> --resume`; resume re-verifies
   every stopped writer and source digest and fails closed (recovering) on any change.
5. A manifest is only a recovery point after a **restore drill** has passed against it.

## Restore

1. Choose an explicit manifest ID (never "latest"). Obtain its digest through the approval record and pass `--expect-sha256`.
2. `restore --manifest <id>` verifies: manifest schema/digest/completion, environment, pinned versions, every asset checksum, extracted
   inventories (including WAL/queue files), object staging, `promtool tsdb list`, Grafana `integrity_check`, then starts an **isolated**
   stack (separate project, ports, scratch data, restored config revision, no Collector, no object store reachable) and replays the recorded
   baseline (Prometheus queries at a fixed historical instant, rules, dashboards, Loki lines, Tempo traces, Alertmanager silences).
3. On any failure the scratch tree is kept as `restore/<id>.failed`, the verification stack is removed, and live data is untouched.
4. `cutover --restore-id <id>` (dev) requires a passed report and a stopped stack, keeps the previous state as `data.prev-<ts>`, and rolls the
   renames back on error. Production cutover is a reviewed volume switch owned by the cloud controller; keep the old host and volume until accepted.

Record in the drill log: manifest ID, duration, checksum result, probe results, operator.

## Secrets and access

Secrets are never archived. Recovery sources: ingest token, Grafana admin password and ingest TLS cert/key come from Secrets Manager (production) or
`.data/<env>/secrets` (dev, generated locally, git-ignored). Grafana and the data stores have no public listener: operate through SSM
port forwarding to the host's loopback.

### Rotating the ingestion token or the TLS certificate (no restart)

Measured on the pinned Collector (`evidence/rotation-evidence.json`): rotation is seen **without a restart only** when the secret is replaced by
*atomic rename inside its mounted directory*. Overwriting a file in place also works for the token. Replacing a single bind-mounted file is never seen.
1. Token: write the new value to `<secrets>/ingest/token.new` (mode 0640, owner of the container user), then `mv -f token.new token`. The Collector accepts
   the new token immediately and refuses the old one; update every sender (Core, BFF, workers) first or the rotation drops telemetry.
2. Certificate: write `server.key.new` and `server.crt.new` in `<secrets>/tls/`, then `mv -f` the key and the certificate. The Collector serves the new
   certificate within `reload_interval` (`1m`; measured 61 s). With the mTLS overlay the client CA file is re-read on the same interval.
3. Verify: `openssl s_client -connect <collector>:4318 </dev/null | openssl x509 -noout -fingerprint -sha256` matches the new certificate, and an
   authenticated synthetic request returns 200.
Nothing automates this yet; whoever distributes the secret from Secrets Manager must follow the same write-then-rename pattern.

## Not covered

High availability (single host), cross-region recovery, Lambda telemetry, EBS/host metrics, real alert delivery. See the handover document.
