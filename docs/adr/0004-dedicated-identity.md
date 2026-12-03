# ADR 0004: Dedicated Better Auth identity service

- Status: Proposed
- Date: 2026-12-02

## Context

Identity data has a different access boundary and lifecycle from participant preferences and event configuration. The service must support future external OIDC providers, school providers and organization-team Keycloak.

## Proposal

Run Better Auth in a dedicated TypeScript/Bun service with an isolated PostgreSQL database and app/migration roles. Keep email/password authentication and public sign-up disabled in the initial setup. Configure providers only after their availability and account policy are reviewed.

## Consequences

Identity credentials and session tables are isolated from Core. OIDC provider lifecycle, school-specific issuer metadata, key rotation, secure cookie deployment and future Keycloak integration remain unimplemented; no credentials are checked in.
