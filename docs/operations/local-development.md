# Local development

## Prerequisites

- Bun version pinned by `package.json` (`bun@1.4.4`).
- Rust toolchain pinned by `rust-toolchain.toml` (`1.100.0`) with Cargo.
- Docker Engine with Docker Compose v2, or Podman with a compatible Compose provider.
- `just` and Playwright Chromium for browser smoke tests. Buf CLI is installed
  in the Bun workspace, and Rust Protobuf generation uses a vendored `protoc`.
- k6 is optional as a host tool; `just smoke` can run the pinned k6 container
  through Docker or Podman when a local k6 binary is not installed.

No AWS account, cloud credentials, real school credentials, email provider credentials, or personal data is needed for local development.

## Native worktree runner proposal

FK-003 proposes a container-free developer loop. This is a specification, not an available command yet. Until FK-003B lands, `just dev` still starts the Compose profile described below. Runner tooling will use Bun and Effect for asynchronous work, process lifecycles, and cleanup, matching the TypeScript service convention.

```mermaid
flowchart LR
  Dev[Developer] --> Just[just dev]
  Just --> Runner[ForumKit runner\nBun + Effect]
  Runner --> Prex[Prex local session\nport allocation and process graph]
  Prex --> Web[Web BFF\nloopback]
  Prex --> Identity[Identity\nloopback]
  Prex --> Core[Core Rust service\nloopback]
  Web --> Core
  Web --> Identity
  Browser[Browser] -->|selected preview only| Web
  Core --> DBs[(Shared local PostgreSQL\nper-worktree databases/roles)]
  Runner --> Jobs[Optional in-memory job adapter]
  Runner --> Objects[Worktree object directory]
  Runner --> Mail[Optional Mailpit sink\nloopback only]
```

The runner will identify a worktree with its canonical `git rev-parse --show-toplevel` path, hash that path for a short stable local ID, and use that ID for its Prex session names, database names/roles, generated environment file, logs, and object directory. It will use a per-worktree lock so two runner processes cannot control the same worktree. Different T3 Code worktrees can run concurrently without relying on branch names.

The host runs one shared local PostgreSQL server. The runner accepts only a Unix socket or loopback connection, then creates separate Core and Identity databases and app/migration roles for this worktree. It runs the existing migrations with those credentials. It must not import `.env.example`'s fixed Compose passwords, read production data, or accept a remote database URL. Generated local values live under an ignored `.local-dev/<worktree-id>/` directory with owner-only permissions. Cleanup drops only the databases and roles whose generated names match that worktree ID, after active connections end and after typed confirmation.

Prex is the proposed session manager and port allocator. I verified the installed `prex` CLI reports version `0.1.0`, `prex list --json` returned an empty list, and its current command help includes `start`, `list`, `status`, and `stop`. The hosted [configuration guide](https://prex.djl.foundation/docs/configuration/) documents `config/prex.toml`, named service graphs, dependency/readiness checks, and up to five port roles per graph. The [session guide](https://prex.djl.foundation/docs/sessions/) documents JSON session records with working directory and log path, and stopping a session to release ports and child process groups. These were the available interfaces at review time. The Prex site is documentation and installation; ForumKit uses the local CLI and config, with no hosted API or credentials.

The base Prex graph should reserve separate ports for Web, Identity, Core gRPC, and Core HTTP. Core exposes readiness and metrics on the same HTTP listener. Optional Solver and email profiles use separate named sessions so each graph stays within Prex's five-role limit. The config contains command arrays, port templates, and readiness probes only. `dev-list`, `dev-logs`, and `dev-down` must select records by verified worktree path and Prex session ID, not by a possibly reused name. `dev-down-all` stops only recorded ForumKit sessions. It must never call global `prex stop-all`.

The runner integration contract is local CLI plus `config/prex.toml`, not a hosted HTTP API. The installed CLI and public documentation were inspected, but an actual ForumKit service graph was not started. FK-003B must verify the installed CLI's JSON fields, worktree matching, five-role allocation under parallel starts, process-group shutdown after a child crash, retained log paths, and recovery from a stale runner lock. It must pin or check a supported Prex version. If `prex.djl.foundation` was intended to mean a remote port-allocation API, its current public docs provide no endpoint or credentials; that interface remains unresolved and must be specified before any remote call.

Process Compose was evaluated. It provides process dependencies, health state, logs, and a terminal UI, but it does not allocate ports or identify worktrees. Current Prex already provides a local process graph, named port allocation, readiness, session logs, and process-group shutdown. Running both supervisors would duplicate dependency and shutdown ownership, so FK-003B should use Prex alone first. Reconsider Process Compose only if a local acceptance run shows a specific missing lifecycle feature.

Current binds need a small local-development change. Web's current Vite script uses `0.0.0.0`; its Prex command must bind to `127.0.0.1`. Core already accepts `CORE_GRPC_BIND` and `CORE_HTTP_BIND`, which the runner can set to loopback. Identity currently hardcodes `0.0.0.0`, so FK-003B must add a host setting and use loopback locally. Rust hot reload can use a pinned `cargo-watch` command; Vite already provides TypeScript hot reload. The process graph waits for the Web and Identity HTTP checks and Core `/readyz` before reporting ready.

Local adapters stay local and synthetic:

- Asynchronous jobs use a loopback-only development queue adapter with a bounded in-memory queue that resets on runner restart. It has no AWS credentials, accepts only the pseudonymized job contract, and does not claim to emulate SQS durability or redelivery.
- Object storage uses a filesystem adapter under `.local-dev/<worktree-id>/objects/` with service-specific subdirectories.
- Email uses a native Mailpit binary on loopback. The Mailer local configuration must accept only a loopback SMTP sink while preserving the Compose `mailpit:1025` restriction. No public SMTP host or real email can be configured through the local runner.

Only the process graph needed by the selected development profile should start. The optional Solver remains off by default because it is a stub. Jobs, object storage, and the email sink start only when the feature under development uses them. All internal HTTP, gRPC, job, SMTP, and database listeners bind to loopback. Prex may expose the selected browser preview through its private Tailscale option, but it must never forward internal service ports.

The proposed command interface is:

| Command | Scope |
| --- | --- |
| `just local-setup` | Check Bun, Rust, Just, Prex, local PostgreSQL client/server, and optional Mailpit; create this worktree's local config, databases, roles, and migrations. |
| `just dev` | Start the native Web, Identity, and Core graph for this worktree. |
| `just dev-list` | List ForumKit runner instances across worktrees using their verified local registry and Prex session records. |
| `just dev-logs` | Follow logs for this worktree's active session; retain stopped logs until cleanup. |
| `just dev-down` | Stop only this worktree's sessions and child process groups, then release their Prex ports. Leave the shared PostgreSQL server running. |
| `just dev-clean` | After typed confirmation, remove only this worktree's databases, roles, local objects, generated secrets, and logs. |
| `just dev-down-all` | Stop every registered ForumKit runner instance on this machine. Preserve databases and all other Prex sessions/processes. |

After FK-003B and the later root-`Justfile` integration change both land, move the current Compose recipes to explicit names such as `just dev-compose`, `just dev-compose-email`, and `just dev-compose-observe`. Keep Compose for deployment-image and integration testing. Do not remove its existing loopback bindings or database-boundary checks.

## Start the stack

```sh
just setup
just dev
```

`just setup` copies `.env.example` to ignored `.env` if needed, installs Bun dependencies from `bun.lock`, and fetches Cargo dependencies from `Cargo.lock`. The Compose stack includes PostgreSQL, a repeatable database-bootstrap job, Core and Identity migrations, Core, Identity, the TanStack web app and Traefik. Both migrations wait for PostgreSQL readiness and successful bootstrap completion. Open `http://forumkit.localhost:8080`; the development status screen makes a real native gRPC `GetServiceInfo` call and shows a bounded unavailable message if Core cannot be reached.

The local database listens only on `127.0.0.1:5432`. Web traffic enters through `127.0.0.1:8080`. Internal gRPC ports are not published. Example passwords are fixed placeholders for a local-only environment; do not reuse them outside that stack.

PostgreSQL does not automatically restart after a local startup failure. This
lets Compose report one actionable error instead of repeatedly restarting a
broken database container. Fix the reported cause, then rerun `just dev`.

Optional profiles:

```sh
just dev-email       # Adds Mailpit and the Mailer; mail is captured locally
just dev-observe     # Adds OTel Collector, Prometheus and Grafana
```

Mailpit UI is at `http://localhost:8025`; Grafana is at `http://localhost:3002`; Prometheus is at `http://localhost:9090`. All are loopback-only. Never change the local mail transport to a public SMTP host; production delivery is not implemented.

## Useful commands

| Command | Action |
| --- | --- |
| `just setup` | Prepare local environment and install dependencies |
| `just dev` | Build and run the core local Compose profile |
| `just dev-email` | Run Core profile plus local Mailpit and Mailer |
| `just dev-observe` | Run Core profile with optional observability |
| `just down` | Stop project profiles |
| `just build` | Build web and Rust workspace |
| `just check` | Lint, typecheck, Rust fmt/Clippy and Buf checks |
| `just test` | Run TypeScript and Rust unit tests |
| `just integration` | Start local PostgreSQL, reapply role boundaries, migrate, test Bun-to-Tonic gRPC and cross-database denial |
| `just generate` | Regenerate TypeScript Protobuf bindings and check Rust codegen |
| `just migrate` | Run Core and Identity migrations |
| `just logs` | Follow core profile logs |
| `just smoke` | Run Playwright and k6 against an explicit permitted URL |

`just smoke` requires `K6_BASE_URL`. It rejects non-local URLs unless `K6_AUTHORIZED_TARGET=true` is explicitly set. Never point it at public production systems. Browser and bounded k6 smoke tests also run against local targets in CI.

## Database boundaries

The `database-bootstrap` job reconciles separate `forumkit_core` and `forumkit_identity` databases, app and migration roles, schema ownership, and least-privilege grants. It is safe to rerun after an interrupted bootstrap and runs before either migration job. `just integration` runs it twice against the existing local volume, reapplies the database boundary revocations, and checks both cross-service database denials. If bootstrap fails, inspect its logs and rerun `just migrate`; removing `postgres-data` is a destructive last resort. Core migration ownership is in `crates/database/migrations`. Identity migrations are generated from Better Auth's schema. The Core service's idle pool has a bounded maximum and no periodic ping task so an idle server does not keep a pausable database awake.

In production, both Rust SQLx and Identity require `DATABASE_TLS_CA_FILE` and verify the PostgreSQL server certificate and hostname. Development and test connections use the local configuration without TLS. Production database URLs must not include `sslmode`, `sslcert`, `sslkey` or `sslrootcert`; those options could override node-postgres's verified CA settings.

`/livez` reports that the process is serving HTTP. `/readyz` reports that required startup checks and listeners completed. Readiness does not poll PostgreSQL after startup, so it remains independent of Aurora's idle pause behavior.

To reset the synthetic local database, stop the stack and remove the named `postgres-data` volume. This destroys local data. No production or remote DB command is part of Justfile.

## Shutdown and troubleshooting

Use Ctrl-C for foreground `just dev`; use `just down` to stop detached/test profiles. If ports conflict, update the local `.env` port values. If generated contracts differ, run `just generate` and commit the source plus generated TypeScript outputs. If the gRPC status view is unavailable, inspect Core migration and startup logs before increasing deadlines.

The development status route is only served with `APP_ENV=development`; it intentionally returns not found when `APP_ENV` is unset, invalid, or production. It is not a production health endpoint.

Buf compatibility checks use the fetched base branch. When that baseline contains no `.proto` files, the initial contract introduction has no previous API to compare; the check reports that case and automatically runs normally once the base branch contains contracts.
