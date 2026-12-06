# ADR 0012: Self-hosted observability with verified recovery

- Status: Proposed
- Date: 2026-12-05

## Context

The Foundation emits limited Core traces and metrics, while the Bun BFF does not yet emit spans. Production needs a private collection path, bounded retention, and a recoverable observability host that can be stopped between events. Telemetry can reveal identity or behavior if request data, credentials, or high-cardinality values enter it.

## Proposal

Run the OpenTelemetry Collector, Grafana, Prometheus, Loki, Tempo, and Alertmanager on a dedicated production EC2 host in a different AZ from the primary application host, in `eu-central-1`. Keep all observability listeners private. Applications send allow-listed telemetry only to the Collector. Loki and Tempo store data in encrypted S3 buckets. Prometheus stores its TSDB on encrypted local EBS; Grafana, Alertmanager, the Collector's persistent sending queues, Tempo's live-store WAL and local blocks, and configuration use encrypted host volumes or versioned files. The proposed Tempo version is v3.1.1 in monolithic `-target=all` mode, pinned by immutable digest at implementation. Backup closes intake, waits for in-flight requests and the configured maximum live-trace flush period, then archives the Tempo WAL and local block state; it does not rely on process shutdown to flush in-memory traces.

Use a versioned `forumkit-observability-backup/v1` manifest with archive expiry, exact Loki/Tempo S3 object version inventories, service digests, configuration revision, EBS snapshot IDs where used, SHA-256 checksums, Collector persistent-queue inventory, and Prometheus, Loki, and Tempo WAL/local-block inventories. Retain each object version referenced by an unexpired manifest; restore stages the exact versions and fails as incomplete if a referenced version is missing or fails integrity checks. Quiesce telemetry intake, stop stateful services, and archive their final state. A freeze verifies the manifest before stopping the host and never resumes ingestion between backup and stop. A single per-environment mutation lock serializes all cloud and observability changes; cloud passes lock ownership into a nested freeze. An incomplete freeze blocks other mutations until the same operation resumes or an authorized recovery fences the prior controller and restores the recorded previous mode. Any replacement execution, including a same-operation resume, must fence its predecessor and acquire a new generation before continuing. Keep proposed retention bounds for metrics, logs, traces, and backups; review them with the data controller before production. Test restoration to a separate volume and S3 prefix before cutover.

No names, emails, credentials, identity/session data, participant references, discussion preferences, political-preference data, payloads, or free-form values may enter metrics, logs, traces, or Collector attributes.

## Consequences

The stack is inexpensive to freeze but is not highly available. EBS, snapshots, S3, and KMS remain billable while stopped; preserving object versions for as long as monthly backup manifests live may increase S3 storage cost. Backup creates a short ingestion interruption so the archive includes consistent files and outstanding WAL. A handled cloud transition failure rolls back to the previous converged mode and verifies application and telemetry readiness; an interrupted operation holds its lock until resumed or fenced and recovered. S3 lifecycle, retention, access, encryption, and restore validation need explicit ownership. Tempo drain verification on the pinned release, Bun span export, production alert rules, access operations, and restore drills remain open work.

See [monitoring architecture and recovery](../../infrastructure/monitoring/README.md), the [FK-003 source note](../architecture/fk-003-source-notes.md), and task FK-003C in [FK-003](../architecture/fk-003.md).
