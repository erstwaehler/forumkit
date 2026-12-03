# ADR 0003: TanStack Start as the Backend for Frontend

- Status: Proposed
- Date: 2026-12-02

## Context

The browser should use ordinary HTTPS and should not receive internal service addresses or call gRPC directly. UI data access should remain server-controlled.

## Proposal

Use TanStack Start Server Functions as the BFF. Server code calls Rust services through native gRPC and propagates trace context. Browser calls use same-origin HTTPS. Do not expose internal gRPC ports publicly.

## Consequences

The BFF centralizes browser-facing composition and avoids duplicating API clients in the browser. The BFF is not an authorization authority by itself; each backend must enforce authorization. Session-to-service identity and production ingress remain open design tasks.
