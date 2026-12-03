# ADR 0002: Rust services and native gRPC

- Status: Proposed
- Date: 2026-12-02

## Context

Core, Solver and Mailer need explicit versioned service contracts and independent runtime boundaries. The browser does not need to speak gRPC.

## Proposal

Use Rust with Tokio and Tonic for backend services, Protobuf as the canonical API, and native gRPC between servers. Generate Rust via `tonic-prost-build` and TypeScript via Buf/ts-proto from the same definitions. Keep internal service endpoints private and use deadlines, message bounds, trace propagation and service authorization.

## Consequences

The contract is language-neutral and streaming remains available if later needed. Code generation and mTLS/service authorization must be maintained; generated output must be reproducible. The current service-information RPCs are foundation diagnostics, not the finished domain API.
