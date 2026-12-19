# Monitoring architecture and recovery proposal

Status: **Implemented for local use and validated locally; production remains Proposed.** FK-003C added runnable configuration, lifecycle tooling and tests
(`infrastructure/observability/`, `scripts/o11y/`, `justfiles/o11y.just`). No production host, bucket, backup or restore exists, no AWS resource was created
or accessed, and nothing here is production-ready until approved real infrastructure passes a restore drill. The existing Compose files in
`infrastructure/compose/observability/` remain optional and unchanged.

Where to look:

| Document | Purpose |
| --- | --- |
| [LOCAL.md](LOCAL.md) | prerequisites, memory/disk settings, commands for the optional local stack |
| [RUNBOOK.md](RUNBOOK.md) | operator procedures and alert anchors |
| [CONTRACT.md](CONTRACT.md) | the single agreed lock/fencing/controller contract with the OpenTofu/cloud lifecycle (FK-003A), the local runner (FK-003B), exit codes |
| [COST-AND-RETENTION.md](COST-AND-RETENTION.md) | retention, limits, cost drivers, charges while frozen |
| [ALERT-ROUTING.md](ALERT-ROUTING.md) | notification routing (nothing is sent by default) |
| [LAMBDA-TELEMETRY.md](LAMBDA-TELEMETRY.md) | proposal: private, authenticated telemetry from Lambda workers (nothing built) |
| [INSTRUMENTATION.md](INSTRUMENTATION.md) | minimum service instrumentation for a dev canary; measured vs pending signals |
| [HANDOVER.md](HANDOVER.md) | results, measured evidence, gaps and risks |
| [../observability/METRICS.md](../observability/METRICS.md) | verified metrics, instrumentation gaps |

Implementation differences from the proposal below, found while verifying against the pinned images: (1) the Collector's `prometheusremotewrite` exporter has no
persistent queue, so metrics reach Prometheus through its native OTLP receiver to keep the file-backed queue the backup guarantee relies on; (2) Tempo
cancels an in-flight block completion on SIGTERM (data stays in the WAL), so the drain also waits for Tempo's completion queue to empty and records any
cancellations in the manifest instead of aborting; (3) Loki reads only the first `-config.file`, so its S3/filesystem selection uses one file with
environment expansion.

## Production topology

Production observability runs on a separate EC2 host in `eu-central-1`, in an AZ distinct from the primary application host. The host runs pinned versions of the OpenTelemetry Collector, Grafana, Prometheus, Loki, Tempo, and Alertmanager. A small version-pinned Compose deployment on EC2, managed by systemd, is the proposed packaging. The container-free requirement applies to the developer loop, not this isolated observability host.

```mermaid
flowchart LR
  subgraph AppVPC[Production application subnets]
    Web[Web BFF]
    Core[Core]
    Identity[Identity]
  end
  subgraph O11yVPC[Same VPC, observability AZ]
    Collector[OTel Collector\nTLS/private receiver]
    Prom[Prometheus\nlocal encrypted EBS]
    Loki[Loki]
    Tempo[Tempo]
    Grafana[Grafana\nprivate admin only]
    Alertmanager[Alertmanager]
    Collector --> Prom
    Collector --> Loki
    Collector --> Tempo
    Prom --> Alertmanager
    Grafana --> Prom
    Grafana --> Loki
    Grafana --> Tempo
  end
  Web -->|allow-listed telemetry only| Collector
  Core -->|allow-listed traces| Collector
  Collector -.->|scrapes private /metrics| Core
  Identity -->|allow-listed telemetry only| Collector
  Loki --> LokiS3[(Encrypted Loki S3 bucket)]
  Tempo --> TempoS3[(Encrypted Tempo S3 bucket)]
  Prom --> BackupS3[(Versioned backup S3 bucket)]
  Grafana --> BackupS3
  Alertmanager --> BackupS3
  Operator[Operator through SSM or approved VPN] --> Grafana
```

The host has no public IP or public listener. Security groups permit OTLP writes from named application security groups to the Collector's receiver ports. A separate rule permits only the Collector security group to reach Core's private HTTP listener for `/metrics`; no public or app-ingress path reaches it. That listener also serves `/livez` and `/readyz`, so keep the rule limited to the Collector and do not add other observability-to-application access. Grafana, Prometheus, Loki, Tempo, and Alertmanager are not internet-accessible. Operators use SSM port forwarding or a separately approved private access path. The app subnet cannot access the storage/query ports directly.

Core already exports `/metrics` on its HTTP listener, and the local Prometheus configuration scrapes that endpoint. In production, the Collector's pinned Prometheus receiver scrapes Core over the private rule above, then sends the metrics to Prometheus through the pinned Collector configuration. This requires no new Core instrumentation. Keep metric labels bounded to service and method names under the [service boundary rules](../../docs/architecture/service-boundaries.md).

Loki and Tempo use S3 object storage. Loki's WAL and checkpoints, Tempo's live-store WAL and local blocks not yet committed to S3, Prometheus's TSDB, Grafana's SQLite state, Alertmanager silences, the Collector's persistent sending queues, and configuration live on encrypted EBS. Tempo is proposed at `grafana/tempo:3.1.1` in monolithic `-target=all` mode, with an immutable image digest selected for deployment. Set `live_store.max_trace_live` to `30s`, `live_store.flush_check_period` to `5s`, and `live_store.flush_op_timeout` to `5m`; verify these settings against the exact pinned release before implementation. EFS/NFS is not a suitable Prometheus TSDB volume. Production Collector exporters use `sending_queue` backed by the `file_storage` extension on this volume; memory-only queues are outside the backup guarantee. This makes the host recoverable but not highly available. The [FK-003 source note](../../docs/architecture/fk-003-source-notes.md) links current vendor storage and recovery guidance.

## Telemetry privacy rules

The application services currently export Rust traces and Core metrics only when configured. The Bun BFF forwards trace context but does not emit its own spans yet. Do not claim end-to-end traces until a Bun-compatible exporter is selected and verified.

The Collector accepts only approved service/method names and bounded low-cardinality attributes. It drops request/response bodies, names, email addresses, account/session identifiers, credentials, authorization headers, cookies, participant references, discussion preferences, political-preference data, and free-form error values. No secrets or personal participant information may enter telemetry, including resource attributes and log labels. SQS payloads and backup archives are not telemetry, but still need encryption, access limits, short retention, and separate privacy review.

## Backup format and schedule

The proposed manifest is versioned as `forumkit-observability-backup/v1`. Each backup records:

- manifest version, environment, UTC creation time, operation ID, EC2 instance ID, persistent EBS volume IDs/roles, stop timestamp, and exact service image digests;
- nominal archive `expires_at` and a versioned Loki/Tempo object-inventory reference with its SHA-256 checksum; expiry makes removal eligible but the checkpoint remains until its replacement is verified;
- configuration revision and included service inventory;
- archive object keys, S3 version IDs, byte sizes, SHA-256 checksums, and KMS key ARN;
- EBS snapshot IDs and volume roles, if a snapshot supplements the file archive;
- Prometheus TSDB directory and WAL segment inventory, Loki WAL and checkpoint inventory, Tempo live-store WAL and local block inventory, Collector persistent-queue file inventory, Grafana database state, Alertmanager state, dashboards, data sources, rules, service configuration, and one cutoff-current state per Loki/Tempo object key: `IsLatest` version ID, size, SHA-256, or an explicit current delete-marker record;
- completion state for each service and upload, plus the result of integrity checks.

Do not put telemetry payloads, secrets, participant identifiers, or raw logs in the manifest. Keep config and dashboards in version control as the source of truth; the archive preserves the running revision and mutable Grafana/Alertmanager state.

`just o11y prod backup` uses a maintenance window for stateful files and acquires the shared mutation lock before it pauses writes or inventories S3. It closes OTLP intake, waits for in-flight requests to finish, and stops the Collector cleanly. The durable phase record stores the Collector stop time as a conservative upper bound for the last span Tempo could accept. Tempo stays running for at least `max_trace_live + flush_check_period` after that time, so the pinned version moves traces held in memory into its local WAL. FK-003C must verify this drain and clean-stop behavior against the exact image digest and abort if Tempo reports a flush error or clean stop does not finish within the configured five-minute `flush_op_timeout`. It then stops Prometheus, Loki, Tempo, Grafana, and Alertmanager before copying their state. The archive includes the Collector's complete persistent-queue directory, the full Prometheus TSDB including `wal/` and head data, Loki's configured WAL directory and checkpoint files, Tempo's complete live-store WAL and local block directory, Grafana and Alertmanager state, and the versioned config and service inventory. After all object-store writers stop, it inventories exactly one current state per Loki/Tempo key at the cutoff, recording the current `VersionId` and SHA-256 or the fact that the key is currently deleted by a delete marker. It stores the inventory object key/version/checksum in the manifest. The operation uploads the archive and inventory to deterministic operation-scoped, checksum-addressed keys in a private versioned S3 bucket with KMS encryption, verifies them, and publishes the manifest last. Prometheus and Loki WALs, Tempo's live-store WAL and staged blocks, and Collector queues remain in the archive so accepted but not-yet-uploaded data can be recovered.

Loki and Tempo buckets have versioning enabled. Their active query-retention targets remain 30 and 14 days through the services' retention compactors. A version referenced by a live backup manifest is retained until that manifest is retired. The version-aware retention controller is a state-changing O11y operation: it must acquire the shared environment mutation lock before deleting a manifest or object version. A backup holds that same lock from before its inventory through verified manifest publication or abort, so retention cannot delete an inventoried version in the gap before the manifest references it. Loki and Tempo service roles cannot permanently delete object versions. Disable S3 Lifecycle expiration for these data buckets; only the locked retention controller may permanently remove noncurrent versions, and only when no live manifest references them. Keep three rolling calendar-month checkpoints. Set each manifest's nominal `expires_at` to 93 days after creation so all three checkpoints remain available through month-length variation; this is a proposed retention bound that requires data-controller approval before production. Expiry is an eligibility time, not an automatic deletion deadline: the retention controller retires the oldest checkpoint only after its nominal expiry and after the successor manifest and assets verify. Preserve the 7 daily and 4 weekly copies. If a scheduled replacement fails, keep the previous good checkpoint beyond 93 days, report the age extension and its cost in status, and retry. This can extend S3 storage costs beyond active query retention. If any listed version is missing or its SHA-256 check fails, restore is incomplete and cannot be accepted as a full recovery point.

Each upload phase is recorded before and after the S3 operation. On same-operation resume, O11y recomputes the stopped local artifact checksum, looks up the deterministic operation-scoped asset key, and adopts a completed object version only when its checksum and operation metadata match. It aborts incomplete multipart uploads and reuploads missing assets. A mismatched object is never adopted; the attempt is recorded as failed and a fresh checksum-addressed attempt key is used only after the local source verifies unchanged. The inventory and manifest are written only after every archive asset has a verified S3 version ID. If the manifest upload completed before the controller stopped, resume verifies and adopts that exact manifest version. Orphaned partial assets without a committed manifest are not restore points and are deleted later by the locked retention controller.

For `down`, backup, and freeze, any error after OTLP intake has been closed or a service stop has been attempted triggers recovery under the environment mutation lock. A standalone O11y command restarts every service it stopped, checks readiness, and reopens intake only after all dependencies are healthy; this restores the previously running state after a failed `down`. The cloud controller owns recovery for a nested freeze: on a handled failure it restores the previous converged cloud mode, observability runtime, application intake, queue consumers, and ingress, and marks the transition `rolled_back` only after health checks pass. The operation record captures the failed phase and recovery result, including when a stop fails before the service actually stops. If recovery fails, the operation becomes `recovery_required`, intake remains closed, and the lock stays held. Use `just o11y prod recover` for a standalone O11y operation or `just cloud-recover prod` for a cloud-owned freeze; each resumes or rolls back its own recorded operation after fencing the prior controller. A new mutation cannot take its place. A successful backup restarts the stack and reopens intake only after readiness returns.

`freeze` closes OTLP intake, waits for in-flight requests, stops the Collector, records its stop time, waits for Tempo's configured live-trace drain bound from that conservative last-acceptance time, and stops the stateful services. It archives their final stopped state, including Collector queues, Prometheus and Loki WALs, and Tempo's live-store WAL and local blocks. It verifies the manifest while all services remain stopped, then stops the EC2 instance without restarting ingestion between backup and stop. No later telemetry writes can make the manifest stale. S3 data, encrypted EBS volumes, and snapshots remain in place.

Each backup and freeze uses an operation ID and manifest key and shares one per-environment mutation lock with cloud transitions. A nested freeze inherits the cloud operation ID and fencing token; it cannot release the lock or restart services independently. While a freeze is `in_progress`, `up`, `down`, `backup`, and `restore` refuse to run. Only `freeze` with the same operation ID may resume it; `status` remains read-only. A replacement execution must fence the prior controller and acquire a new fencing generation before it can resume, even when it uses the same operation ID. Resume reads the durable per-service phase record. It verifies the OTLP gate remains closed and that every service already recorded as stopped is still stopped. It continues the remaining drains and graceful stops in order, including Tempo's drain from the recorded Collector stop time; if that time is missing or uncertain, it waits the full configured drain interval again. It does not create a manifest until all writers are stopped. If a previously stopped writer has restarted or a remaining writer cannot stop, the operation records the failed phase, creates no manifest, and does not stop the EC2 host; it runs the standard recovery path, marking the operation `aborted`/`rolled_back` only after service health returns, otherwise `recovery_required` with the lock held. If an archive or manifest already exists, resume recomputes SHA-256 for every source file and archived object and fails closed on any mismatch before stopping the host. If archiving has not begun, it inventories and archives the unchanged stopped files under the same operation ID. If the manifest is verified and the EC2 stop completed but the completion write was interrupted, resume verifies the archive and stopped host, then records the freeze `complete`. Cloud must reconcile that child record before it may remove application compute. If only the EC2 stop was interrupted, resume rechecks the manifest and completes the stop. The operation is marked complete only after the host is stopped and its record is finalized. A handled failure that restores service marks the child `aborted` (standalone) or `rolled_back` (nested Cloud) and the parent `rolled_back` before lock release; a later attempt gets a new operation ID and cannot overwrite its archive. An interrupted operation can be abandoned only through the matching `recover` command, after the old controller is fenced and the previous mode is verified healthy. Backups and freezes never silently reuse a manifest for a different point in time.

Starting retention proposal, subject to privacy/controller approval before production:

| Data | Retention target | Notes |
| --- | --- | --- |
| Prometheus TSDB | 30 days on EBS | Bounded local capacity; old blocks expire automatically. |
| Loki active query data | 30 days in S3 | Version IDs referenced by unexpired backup manifests remain available after active query retention. |
| Tempo active query data | 14 days in S3 | Trace retention is shorter because traces are high-volume and can reveal behavior; referenced versions remain until archive expiry. |
| Verified backup archives | 7 daily, 4 weekly, and 3 rolling calendar-month copies; 93-day nominal eligibility | Remove an expired monthly checkpoint only after its replacement is verified; retain it longer if a replacement fails. Data-controller approval is required before production. |
| Config/dashboards | Git history plus each backup manifest | No telemetry payloads or credentials committed to Git. |

Before production, confirm these targets against event incident-response needs and the data controller's retention schedule. Do not extend retention silently.

## Integrity and restoration

`just o11y prod restore` requires an explicit manifest ID. It verifies the manifest schema, SHA-256 hashes, S3 object version IDs, KMS access, archive contents, and pinned image digests before touching the running host. The inventory scope is one current state per key at the backup cutoff: one `IsLatest` object version with its source version ID and checksum, or an explicit current delete-marker record. It does not reconstruct unrelated noncurrent history. Restore uses a new empty, versioned staging prefix. For each nondeleted key it copies only the exact cutoff version once, making that copy the current staged version. For a key recorded as deleted, it copies no older object and creates a delete marker as the current staged version. If a restore retry has already created staged versions, it replays the cutoff object or delete marker last. The restore operation record stores the source-to-staging version-ID mapping. Before service startup, `ListObjectVersions` verifies each staged key's current version and checksum or its current delete-marker state against the manifest. A missing or mismatched referenced object fails full restore; it must not be reported as a successful restore or accepted recovery point. The procedure restores to a new encrypted volume and staging prefixes; it never overwrites the active data directory during validation.

The recovery check lists the restored Prometheus blocks with the version-matched `promtool tsdb list`, starts services in isolation, runs the Prometheus health check and synthetic queries, checks Grafana database integrity and dashboard provisioning, validates Alertmanager state, and verifies every listed Loki/Tempo cutoff-current state in the staging prefixes. For each restore drill, FK-003C submits a unique synthetic trace with generated, non-participant data after the backup operation acquires the lock and before that operation closes intake. It waits for the Collector queue to drain and for Tempo trace-by-ID to return the submitted spans, then records the trace ID and operation ID. The drill restores the exact manifest produced by that backup and queries its trace while the restored Tempo instance has no S3 read or write access. The query must succeed from the archived local WAL/block state; this prevents a pre-existing or newly uploaded S3 copy from making the drill pass. Only after every check passes may an operator switch the host or attached volume. Keep the prior host and volumes until the switch is accepted. A failed restore leaves production telemetry untouched and reports the failed component.

Run a restore drill at least quarterly and before each event. Record the manifest, restore duration, checksum result, query result, and operator. A backup without a successful restore drill is not accepted as a tested recovery point.

## Commands and lifecycle

```sh
just o11y prod up
just o11y prod down
just o11y prod backup
just o11y prod freeze
just o11y prod recover
just o11y prod restore
just o11y prod status
```

These commands are proposed and are not available yet. `up`, `down`, `backup`, `freeze`, `recover`, and `restore` require protected production approval; `backup` also requires a maintenance window. All mutations share the per-environment lock with `cloud`. `up` starts only the observability runtime and verifies its private endpoints; it refuses while a freeze is incomplete or the desired cloud mode is `dead`. `down` closes OTLP intake, waits for in-flight requests, stops the Collector and records that stop time, keeps Tempo running for `max_trace_live + flush_check_period` after that conservative last-acceptance bound, then cleanly stops Tempo within `flush_op_timeout` before stopping the remaining services and EC2 host. It retains EBS and S3 data without creating an archive. If a drain or stop fails, it follows the recorded recovery path and does not report a successful shutdown. `backup` captures a consistent stopped-service snapshot, then restarts the stack and opens intake after readiness. `freeze` captures and verifies the final stopped-service state, then stops the host without restarting ingestion. `recover` resumes or abandons a recorded failed/interrupted operation only after fencing its previous controller, then verifies health before releasing the lock. `restore` requires an explicit manifest ID and manifest-scoped approval. `status` is read-only and reports host state, data volumes, S3 archive age, last integrity result, operation phase, and running version digests. `cloud ... dead` calls `freeze` with inherited lock ownership and cannot complete until backup and stop phases succeed.

See [FK-003](../../docs/architecture/fk-003.md) for state boundaries, cost drivers, networking, command ownership, and implementation task FK-003C.
