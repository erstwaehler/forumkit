# ADR 0005: PostgreSQL and service-owned data

- Status: Proposed
- Date: 2026-12-02

## Context

Core and Identity need durable relational state. A shared database credential would create avoidable cross-service access, while the product schema is not yet known.

## Proposal

Use PostgreSQL locally and target Aurora Serverless PostgreSQL compatibility in AWS. Give Core and Identity separate databases and distinct runtime/migration credentials. Revoke unnecessary `PUBLIC` privileges on service databases and schemas. Production connections must use TLS with a configured trusted CA and full hostname verification. Introduce schemas only as their service owns useful persisted data. Solver and Mailer do not receive general database access.

## Consequences

Local and target relational behavior are aligned, with ownership visible in grants. Aurora engine/version and scale-to-zero behavior must be verified before target deployment. The initial Core migration is intentionally only a schema boundary, not the full event data model.
