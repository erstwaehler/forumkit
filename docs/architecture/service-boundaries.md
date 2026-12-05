# Service boundaries

Status: proposed domain responsibilities; only the narrow foundation RPCs are implemented.

| Service | Owns | Must not own or receive | Foundation state |
| --- | --- | --- | --- |
| Identity | Authentication, external provider links, identity records and sessions | Discussion preferences, allocation inputs, Core or admission database credentials | Better Auth is initialized with email/password disabled; no provider or registration flow is configured. |
| Core | Event configuration, schools, pseudonymous participants, topics, preferences, room plans, assignments and admission | Identity passwords/secrets or unnecessary identity profile fields | Rust/Tonic service-information and health RPCs; bounded SQLx Core pool and first schema migration. |
| Solver | Deterministic allocation jobs over pseudonymized IDs and constraints | Names, emails, credentials, direct identity lookup or database access | Versioned input/output messages; runtime returns `UNIMPLEMENTED`. |
| Mailer | Transactional email jobs, templates, idempotency, retries and delivery state | General Identity/Core database access or unrelated participant records | Versioned job RPC and development-only Mailpit SMTP transport. |

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Web BFF
  participant I as Identity
  participant C as Core
  participant S as Solver
  participant M as Mailer
  B->>W: HTTPS Server Function
  W->>I: HTTPS session lookup (planned)
  W->>C: native gRPC with propagated trace context
  C->>S: pseudonymized job (planned)
  C->>M: email job (planned)
```

Core, Identity, Solver and Mailer are separate processes and package boundaries. They do not share database roles. The Core DB uses a runtime role with CRUD rights only on its schema and a separate migration role. Identity uses its own database and app/migration roles. PostgreSQL `PUBLIC` privileges are revoked on both service databases and their schemas. Integration smoke checks assert that the Identity app role cannot connect to Core and the Core app role cannot connect to Identity. No database or database URL is configured for Solver or Mailer.

The BFF must authenticate the browser session and pass a verifiable caller identity or service assertion. Each service must enforce its own authorization and validate the assertion; network reachability or a trusted BFF is not authorization. The current service-information RPCs are intentionally unauthenticated development diagnostics and must not be used as product authorization.

Mailer `SubmitEmail` currently has no caller authorization. Its only adapter is restricted to `APP_ENV=development` and the local Mailpit sink, but any workload on the shared Compose network can submit messages to the local capture inbox. Before any non-local Mailer deployment or real delivery adapter, authorize caller identities and methods, restrict SMTP reachability to Mailer and Mailpit, and add rate limits and idempotent job handling.

Local Compose uses private application and Mailer networks and only publishes PostgreSQL, Traefik, Mailpit UI and optional monitoring to loopback. The Mailer network is isolated from application workloads; its gRPC port is not published. The Rust gRPC ports are internal. In production, Core requires mutual TLS certificate, key and client CA files. Identity and Core production PostgreSQL connections require `DATABASE_TLS_CA_FILE`, CA verification and hostname verification. Deployment identity issuance, rotation and per-RPC authorization are still open work. Identity's HTTP endpoint must sit behind a reviewed TLS ingress, use secure cookies, and trust forwarded headers only from that ingress.

Core and Identity expose separate `/livez` and `/readyz` HTTP routes for internal orchestration. Readiness is established after the initial database startup check and listener binding. It is not a periodic database probe; loss of a database connection is handled by application requests, so health checks do not keep Aurora Serverless awake.

## Contract rules

- Protobuf is canonical under `proto/forumkit/<service>/v1`.
- Use additive schema evolution and never reuse deleted field numbers.
- Run Buf lint and breaking checks in CI against the repository default branch or an explicitly pinned baseline.
- Do not add names, email addresses, school rosters or discussion preferences to Solver messages.
- Do not log request/response payloads. Metrics labels are bounded to service and method names.
- Production observability may scrape only Core's existing `/metrics` endpoint from the Collector security group. Keep Core's HTTP listener private; it also serves `/livez` and `/readyz`.
- Use deadlines and bounded messages; foundation defaults are 2.5 seconds at the BFF, 10 seconds at Core, and 64 KiB messages.

## Data flow still to design

Admission credentials must be random, scoped, short-lived, and single-use or replay-detected. The Core-to-Solver pseudonymization lifecycle and re-identification boundary need a reviewed protocol. Mailer must receive only the minimum destination and template variables, with idempotency and redacted delivery status. These are follow-up design tasks, not claims about the current foundation.
