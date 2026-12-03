# ADR 0009: Bun and Effect for TypeScript

- Status: Accepted
- Date: 2026-12-03

## Context

ForumKit uses TypeScript for the TanStack Start BFF, Better Auth identity service, shared packages and developer tooling. These components need a consistent runtime, dependency workflow and way to manage asynchronous failures and resource lifecycles. The project requires Bun and Effect and must not add a Node.js runtime.

## Decision

Use Bun as the only TypeScript runtime, package manager and script runner. Use Effect for asynchronous composition, typed failures, interruption and scoped resources where those capabilities help express service boundaries and cleanup. Keep domain transformations synchronous and direct when they do not need effect handling.

## Conventions

- Pin Bun in `package.json`, use Bun workspaces and commit `bun.lock`.
- Run scripts, tests, builds and services through Bun. Vite-based commands that rely on Bun globals must use Bun's runtime explicitly, such as `bun run --bun`.
- Return `Effect` values from reusable asynchronous modules. Convert Promise and synchronous library boundaries with `Effect.tryPromise` and `Effect.try` and handle them at an application boundary.
- Manage pools, subprocesses, long-lived servers and gRPC channels with `Effect.acquireRelease`, `Effect.addFinalizer` or an equivalent scoped lifecycle.
- Use `Effect.runPromise` or `Effect.runSync` at process or framework boundaries; do not detach a failure and rethrow from an unobserved Promise.
- Use Bun APIs and `@types/bun`. Do not add a Node.js runtime or direct `@types/node` dependency. Upstream compatibility types may remain transitive.
- Log fixed event names and safe error categories. Never log participant, identity or authentication data.

## Consequences

TypeScript services share one runtime and a consistent model for failures and cleanup. Effect scopes make database, child-process and long-lived client shutdown explicit. Bun-specific APIs must be tested under Bun rather than delegated to a Node shebang. Effect adds a learning and abstraction cost, so pure, synchronous code should remain plain TypeScript.
