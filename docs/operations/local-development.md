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
