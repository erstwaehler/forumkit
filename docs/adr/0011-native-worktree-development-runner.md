# ADR 0011: Native worktree development with Prex

- Status: Proposed
- Date: 2026-12-05

## Context

The current local stack uses Compose. Multiple T3 Code worktrees need isolated ports and databases, and the proposed everyday loop should start Bun and Rust directly without containers. A shared host PostgreSQL server avoids one database container per worktree, but the current Compose bootstrap uses fixed database and role names.

## Proposal

Identify each local instance by a hash of the canonical Git worktree root. Use a shared loopback-only PostgreSQL server with per-worktree Core and Identity databases and app/migration roles. Generate owner-only local configuration and never accept production credentials or data. Store object files under a worktree-specific directory, use an in-memory local-only async job adapter, and capture email through a loopback Mailpit sink.

Use the existing Prex CLI and `config/prex.toml` as the port allocator and process/session supervisor. Prex's current documentation supports dependency-ordered services, readiness checks, JSON session listing, session-specific logs, process-group shutdown, and up to five port roles in one graph. The base graph needs four roles for Web, Identity, Core gRPC, and Core HTTP. Optional Solver and email services use separate named sessions. Select sessions by verified worktree path and session ID; never use Prex's global stop-all command for ForumKit cleanup.

Process Compose was evaluated and is deferred. Its process orchestration, health checks, and logs overlap with Prex, but it does not allocate ports or distinguish worktrees. Running two supervisors would duplicate readiness and shutdown ownership. Revisit only if a local acceptance run identifies a required Prex lifecycle feature that is missing.

Keep Compose as an optional deployment and integration-testing workflow. When the native runner lands, rename the current Compose `dev` recipe instead of deleting the workflow.

## Consequences

The common local loop runs without containers and supports parallel worktrees with separate state. The runner must parameterize the current fixed database bootstrap, make Identity's bind host configurable, constrain every listener to loopback, and preserve the existing Mailpit-only mail boundary. Prex's five-role limit requires separate optional service graphs. The local queue is intentionally volatile and does not claim to emulate SQS durability or redelivery.

No ForumKit Prex config or native runner exists yet. The local PostgreSQL service, two-worktree port isolation, crash recovery, migration behavior, and cleanup ownership require an executable acceptance run. See [local development](../operations/local-development.md) and task FK-003B in [FK-003](../architecture/fk-003.md). Prex sources: [configuration](https://prex.djl.foundation/docs/configuration/) and [sessions](https://prex.djl.foundation/docs/sessions/).
