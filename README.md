# ForumKit

ForumKit is an open-source, privacy-first event management platform. It is being
built for the Erstwählerforum Stade 2027 and is designed to be reusable for
other events.

This repository contains the first working foundation: a TanStack Start web
application acting as a backend for frontend, a Rust/Tonic Core Service, a
separate Better Auth identity service, and local PostgreSQL. The web app's
development page shows the Core Service's real gRPC response. No participant
workflow or production allocation solver is implemented yet.

## Start locally

Install Bun 1.4.4, Rust 1.100.0, Just, and Docker Compose v2 or Podman with a
Compose provider. Buf is installed with the Bun workspace. Then run:

```bash
just setup
just dev-compose
```

TypeScript services and tooling run with Bun and use Effect for asynchronous
operations and resource lifecycles. A Node.js runtime is not required.

Open <http://forumkit.localhost:8080>. `just dev-compose` builds the local containers,
runs the Core and identity migrations, and starts the web app, Core Service,
identity service, PostgreSQL, and Traefik. Development values in `.env.example`
are local-only placeholders and must never be reused outside a developer
machine.

`just dev` runs the same services natively, without containers, as an isolated
stack per worktree. It needs a one-time `just local-setup` and the prerequisites
listed in [local development](docs/operations/local-development.md), which also
covers tool setup, commands, and troubleshooting.

## Repository map

```text
apps/web/            TanStack Start BFF and German development page
services/identity/   Better Auth HTTP service, isolated identity database
services/core/       Rust/Tokio/Tonic service and SQLx migration runner
services/solver/     Solver service boundary, no allocation algorithm selected
services/mailer/     Mailer service with a Mailpit-only local transport
crates/              Shared Rust protobuf, database, telemetry, allocation
packages/            Generated TypeScript contracts, SDK, UI, shared config
proto/               Canonical Protobuf definitions
infrastructure/      Local Compose and proposed AWS/OpenTofu design
tests/               Browser, gRPC integration, and opt-in load smoke tests
docs/                Architecture, ADRs, privacy, and operations
```

## Project status

The AWS material is a proposal only. This repository does not provision cloud
resources or claim GDPR compliance, a security certification, or production
readiness. See [the architecture overview](docs/architecture/overview.md) and
[the threat model](docs/privacy/threat-model.md).

## License

ForumKit is distributed under the GNU Affero General Public License, version 3.
See [LICENSE](LICENSE).
