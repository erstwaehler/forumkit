# ForumKit architecture overview

Status: foundation implemented; production architecture decisions remain proposed.

ForumKit is a reusable event platform. The initial event is Erstwählerforum Stade 2027, but event names, schools, rooms, participants and discussion topics belong to event configuration rather than code constants. This repository establishes four independent backend service boundaries, one canonical Protobuf source, and a web Backend for Frontend (BFF).

```mermaid
flowchart LR
  Browser[Browser]
  Web[TanStack Start BFF]
  Identity[Identity Service\nBetter Auth]
  Core[Core Service\nTonic + PostgreSQL]
  Solver[Solver Service\npseudonymized jobs]
  Mailer[Mailer Service\ntransactional jobs]
  IdP[External OIDC providers]
  Browser -->|HTTPS / Server Functions| Web
  Web -->|native gRPC| Core
  Web -->|HTTPS| Identity
  Identity --> IdP
  Core -->|pseudonymized input| Solver
  Core -->|email job| Mailer
  Core --> CoreDB[(Core PostgreSQL database)]
  Identity --> IdentityDB[(Identity PostgreSQL database)]
  Mailer --> Sink[Mailpit in development]
```

The browser uses HTTPS endpoints and TanStack Server Functions. The web server calls Rust services over native gRPC; internal gRPC ports are not published by the local Compose stack. The built TanStack request handler runs in a small Bun HTTP adapter. All TypeScript runtime paths and tooling use Bun; Effect models asynchronous operations and resource lifecycles.

The Bun BFF forwards incoming W3C `traceparent` and `tracestate` headers as gRPC metadata. Rust services emit OpenTelemetry spans to the optional OTLP Collector. The BFF currently does not emit its own spans because the available JavaScript SDK platform adapter targets Node; a Bun-compatible exporter remains a follow-up decision. Production Core and Solver gRPC servers require mutual TLS certificate files when `APP_ENV=production`. Mailer cannot start in production because the only transport is Mailpit. Production authorization, Identity ingress and deployment are not ready or authorized by this milestone.

`proto/` is the canonical contract source. Buf generates Rust code at Cargo build time and TypeScript gRPC clients into `packages/proto/src/gen`. Generated outputs are checked in so normal web builds do not need a separate generator install. Run `just generate` after contract changes and `just proto-breaking` against a selected baseline.

The initial Core migration creates only an owned schema. Identity has separate database roles and Better Auth migrations. Production PostgreSQL clients require CA and hostname verification. Solver receives no database credentials. Mailer has no database credentials and only accepts a development Mailpit transport in this foundation. Core and Identity expose separate liveness and readiness routes; readiness is based on startup checks and does not poll the database.

## Repository map

| Path | Responsibility |
| --- | --- |
| `apps/web` | TanStack Start BFF and the development-only status screen |
| `services/identity` | Better Auth session and identity service |
| `services/core` | Rust/Tonic service, Core PostgreSQL startup and health endpoints |
| `services/solver` | Runtime adapter; solver call explicitly returns `UNIMPLEMENTED` |
| `services/mailer` | Versioned email job contract and Mailpit-only transport |
| `crates/proto` | Rust generation from the canonical Protobuf directory |
| `crates/database` | Core database pool and migrations |
| `crates/allocation` | Deterministic fixture/hash boundary, not an optimizer |
| `crates/telemetry` | Structured logs, trace context and optional OTLP export |
| `packages/proto` | Generated TypeScript types and gRPC clients |
| `packages/sdk` | Server-only native gRPC client and trace propagation |
| `packages/ui` | Small shared accessible UI component package |
| `infrastructure/compose` | Local PostgreSQL, services, Traefik and optional tools |

## Delivery status

Implemented foundation: workspace configuration, one minimal RPC per service contract, Core service-information and standard gRPC health services, Core migration, Better Auth initialization, local Compose profiles, lint/build/test workflows and design documentation. Not implemented: full event domain, sign-in or OIDC provider configuration, user-facing application workflows, production solver, ticketing/admission, real email delivery, cloud resources, production secrets/certificates or formal privacy review.

## Follow-up decisions

See [service boundaries](service-boundaries.md), [AWS target](aws-target.md), [FK-003 coordination design](fk-003.md), and ADRs 001–012. ADR 0009 records the accepted Bun and Effect conventions for TypeScript. ADRs 0010–0012 remain Proposed. The container-free runner, AWS lifecycle, and self-hosted production observability are specifications only; no new runtime behavior is implemented here.
