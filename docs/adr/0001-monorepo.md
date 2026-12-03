# ADR 0001: Monorepo structure

- Status: Proposed
- Date: 2026-12-02

## Context

ForumKit contains a React/TypeScript BFF and shared packages plus Rust services and libraries. One repository enables a single canonical contract, consistent review and reproducible local orchestration while the product is early.

## Proposal

Use Bun workspaces and Turborepo for JavaScript packages, a Cargo workspace for Rust, and one canonical `proto/` tree. Keep service-owned data and runtime boundaries independent inside the monorepo. Use Docker Compose for synthetic local dependencies.

## Consequences

Contributor setup and atomic contract changes are straightforward. CI can become broad and expensive; use path-aware caching without weakening required gates. Repository ownership and release cadence may diverge later and can be split after evidence.
