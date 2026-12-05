# ADR 0008: OpenTelemetry-compatible observability

- Status: Proposed
- Date: 2026-12-02

## Context

Requests cross a TypeScript BFF and Rust gRPC services. Operators need correlated traces and service-level latency without collecting participant data.

## Proposal

Use W3C trace context propagation, structured JSON logs, OpenTelemetry-compatible Rust traces and metrics, and an optional local Collector. The Bun BFF forwards incoming `traceparent` and `tracestate` metadata but does not emit its own spans; selecting a verified Bun-compatible SDK/exporter remains open. Use bounded low-cardinality service/method labels. Do not record request payloads, names, email addresses, credentials, identity/session data, participant references, discussion preferences, political-preference data, or free-form values.

## Consequences

Rust service traces can be correlated with the incoming BFF trace context at the gRPC boundary. Export remains optional in development and must not prevent service startup. Production retention, private Collector access, S3-backed Loki/Tempo, Prometheus WAL backups, restore drills, alert rules, Bun-side span export, and privacy review remain pending. See [ADR 0012](0012-self-hosted-observability-recovery.md) and [monitoring recovery](../../infrastructure/monitoring/README.md).
