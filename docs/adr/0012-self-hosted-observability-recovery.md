# ADR 0012: Self-hosted observability with verified recovery

- Status: Proposed
- Date: 2026-12-05

## Context

The Foundation emits limited Core traces and metrics, while the Bun BFF does not yet emit spans. Production needs a private collection path, bounded retention, and a recoverable observability host that can be stopped between events. Telemetry can reveal identity or behavior if request data, credentials, or high-cardinality values enter it.

## Proposal

Run the OpenTelemetry Collector, Grafana, Prometheus, Loki, Tempo, and Alertmanager on a dedicated production EC2 host in a different AZ from the primary application host, in `eu-central-1`. Keep all observability listeners private. Applications send allow-listed telemetry only to the Collector. Loki and Tempo store data in encrypted S3 buckets. Prometheus stores its TSDB on encrypted local EBS; Grafana, Alertmanager, the Collector's persistent sending queues, and configuration use the same persistent host volumes or versioned files.

Use a versioned `forumkit-observability-backup/v1` manifest with object versions, service digests, configuration revision, EBS snapshot IDs where used, SHA-256 checksums, Collector persistent-queue inventory, and Prometheus and Loki WAL inventories. Quiesce telemetry intake, stop stateful services, and archive their final state. A freeze verifies the manifest before stopping the host and never resumes ingestion between backup and stop. Keep proposed retention bounds for metrics, logs, traces, and backups; review them with the data controller before production. Test restoration to a separate volume and S3 prefix before cutover.

No names, emails, credentials, identity/session data, participant references, discussion preferences, political-preference data, payloads, or free-form values may enter metrics, logs, traces, or Collector attributes.

## Consequences

The stack is inexpensive to freeze but is not highly available. EBS, snapshots, S3, and KMS remain billable while stopped. Backup creates a short ingestion interruption so the archive includes consistent files and outstanding WAL. S3 lifecycle, retention, access, encryption, and restore validation need explicit ownership. Bun span export, production alert rules, access operations, and restore drills remain open work.

See [monitoring architecture and recovery](../../infrastructure/monitoring/README.md), the [FK-003 source note](../architecture/fk-003-source-notes.md), and task FK-003C in [FK-003](../architecture/fk-003.md).
