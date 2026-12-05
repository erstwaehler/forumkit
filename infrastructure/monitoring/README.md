# Monitoring architecture and recovery proposal

Status: Proposed. The local Compose files in `infrastructure/compose/observability/` remain optional and unchanged. This document describes the FK-003 production design; no production host, bucket, backup, or restore has been created or tested.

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

- manifest version, environment, UTC creation time, operation ID, host/AZ identifier, and exact service image digests;
- configuration revision and included service inventory;
- archive object keys, S3 version IDs, byte sizes, SHA-256 checksums, and KMS key ARN;
- EBS snapshot IDs and volume roles, if a snapshot supplements the file archive;
- Prometheus TSDB directory and WAL segment inventory, Loki WAL and checkpoint inventory, Tempo live-store WAL and local block inventory, Collector persistent-queue file inventory, Grafana database state, Alertmanager state, dashboards, data sources, rules, and service configuration;
- completion state for each service and upload, plus the result of integrity checks.

Do not put telemetry payloads, secrets, participant identifiers, or raw logs in the manifest. Keep config and dashboards in version control as the source of truth; the archive preserves the running revision and mutable Grafana/Alertmanager state.

`just o11y prod backup` uses a maintenance window for stateful files. It closes OTLP intake, waits for in-flight requests to finish, and stops the Collector cleanly. It then keeps Tempo running for at least `max_trace_live + flush_check_period` after its last accepted span, so the pinned version moves traces held in memory into its local WAL. FK-003C must verify this drain and clean-stop behavior against the exact image digest and abort if Tempo reports a flush error or clean stop does not finish within the configured five-minute `flush_op_timeout`. It then stops Prometheus, Loki, Tempo, Grafana, and Alertmanager before copying their state. The archive includes the Collector's complete persistent-queue directory, the full Prometheus TSDB including `wal/` and head data, Loki's configured WAL directory and checkpoint files, Tempo's complete live-store WAL and local block directory, Grafana and Alertmanager state, and the versioned config and service inventory. The manifest records file inventories and SHA-256 checksums. The operation uploads the archive to a private versioned S3 bucket with KMS encryption, then verifies object checksums and versions. Prometheus and Loki WALs, Tempo's live-store WAL and staged blocks, and Collector queues remain in the archive so accepted but not-yet-uploaded data can be recovered. Loki and Tempo objects already in their separate S3 buckets remain covered by their own versioning, retention, and integrity checks.

For backup and freeze, any error after OTLP intake has been closed or a service stop has been attempted triggers recovery under the environment mutation lock. A standalone O11y command restarts every service it stopped, checks readiness, and reopens intake only after all dependencies are healthy. The cloud controller owns recovery for a nested freeze: on a handled failure it restores the previous converged cloud mode, observability runtime, application intake, queue consumers, and ingress, and marks the transition `rolled_back` only after health checks pass. The operation record captures the failed phase and recovery result, including when a stop fails before the service actually stops. If recovery fails, the operation becomes `recovery_required`, intake remains closed, and the lock stays held. Use `just o11y prod recover` for a standalone O11y operation or `just cloud-recover prod` for a cloud-owned freeze; each resumes or rolls back its own recorded operation after fencing the prior controller. A new mutation cannot take its place. A successful backup restarts the stack and reopens intake only after readiness returns.

`freeze` closes OTLP intake, waits for in-flight requests, stops the Collector, waits for Tempo's configured live-trace drain bound, and stops the stateful services. It archives their final stopped state, including Collector queues, Prometheus and Loki WALs, and Tempo's live-store WAL and local blocks. It verifies the manifest while all services remain stopped, then stops the EC2 instance without restarting ingestion between backup and stop. No later telemetry writes can make the manifest stale. S3 data, encrypted EBS volumes, and snapshots remain in place.

Each backup and freeze uses an operation ID and manifest key and shares one per-environment mutation lock with cloud transitions. A nested freeze inherits the cloud operation ID and lock token; it cannot release the lock or restart services independently. While a freeze is `in_progress`, `up`, `down`, `backup`, and `restore` refuse to run. Only `freeze` with the same operation ID may resume it; `status` remains read-only. Resume confirms that every expected writer is stopped. If an archive or manifest already exists, it recomputes SHA-256 for every source file and archived object and fails closed on any mismatch before stopping the host. If archiving has not begun, it inventories and archives the unchanged stopped files under the same operation ID. If the manifest is verified but the EC2 stop was interrupted, resume rechecks the manifest and completes the stop. The operation is marked complete only after the host is stopped. A handled failure that restores service is marked `aborted` (standalone) or `rolled_back` (cloud) only after health checks pass; a later attempt gets a new operation ID and cannot overwrite its archive. An interrupted operation can be abandoned only through the matching `recover` command, after the old controller is fenced and the previous mode is verified healthy. Backups and freezes never silently reuse a manifest for a different point in time.

Starting retention proposal, subject to privacy/controller approval before production:

| Data | Retention target | Notes |
| --- | --- | --- |
| Prometheus TSDB | 30 days on EBS | Bounded local capacity; old blocks expire automatically. |
| Loki objects | 30 days in S3 | Loki retention is configured; S3 lifecycle is a second cleanup guard. |
| Tempo objects | 14 days in S3 | Trace retention is shorter because traces are high-volume and can reveal behavior. |
| Verified backup archives | 7 daily, 4 weekly, and 3 monthly copies | S3 lifecycle expires noncurrent versions and old archives only after the manifest has aged out. |
| Config/dashboards | Git history plus each backup manifest | No telemetry payloads or credentials committed to Git. |

Before production, confirm these targets against event incident-response needs and the data controller's retention schedule. Do not extend retention silently.

## Integrity and restoration

`just o11y prod restore` requires an explicit manifest ID. It verifies the manifest schema, SHA-256 hashes, S3 object version IDs, KMS access, archive contents, and pinned image digests before touching the running host. It restores to a new encrypted volume and versioned staging prefix; it never overwrites the active data directory during validation.

The recovery check lists the restored Prometheus blocks with the version-matched `promtool tsdb list`, starts services in isolation, runs the Prometheus health check and synthetic queries, checks Grafana database integrity and dashboard provisioning, validates Alertmanager state, and checks Loki/Tempo bucket access. FK-003C must also submit a synthetic trace before intake closes and confirm its spans are queryable after restoring the selected manifest. Only after every check passes may an operator switch the host or attached volume. Keep the prior host and volumes until the switch is accepted. A failed restore leaves production telemetry untouched and reports the failed component.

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

These commands are proposed and are not available yet. `up`, `down`, `backup`, `freeze`, `recover`, and `restore` require protected production approval; `backup` also requires a maintenance window. All mutations share the per-environment lock with `cloud`. `up` starts only the observability runtime and verifies its private endpoints; it refuses while a freeze is incomplete or the desired cloud mode is `dead`. `down` gracefully stops the services and EC2 host while retaining EBS and S3 data. `backup` captures a consistent stopped-service snapshot, then restarts the stack and opens intake after readiness. `freeze` captures and verifies the final stopped-service state, then stops the host without restarting ingestion. `recover` resumes or abandons a recorded failed/interrupted operation only after fencing its previous controller, then verifies health before releasing the lock. `restore` requires an explicit manifest ID and manifest-scoped approval. `status` is read-only and reports host state, data volumes, S3 archive age, last integrity result, operation phase, and running version digests. `cloud ... dead` calls `freeze` with inherited lock ownership and cannot complete until backup and stop phases succeed.

See [FK-003](../../docs/architecture/fk-003.md) for state boundaries, cost drivers, networking, command ownership, and implementation task FK-003C.
