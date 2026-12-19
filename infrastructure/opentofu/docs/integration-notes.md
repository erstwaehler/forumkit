# Integration notes: changes outside FK-003A ownership

FK-003A owns `infrastructure/opentofu/**`, `scripts/cloud/**`, and
`justfiles/cloud.just`. The following changes are needed elsewhere and were
deliberately not made here.

## Root `Justfile` (integration)

Import the recipes:

```just
import 'justfiles/cloud.just'
```

Until then, run them with
`just --justfile justfiles/cloud.just --working-directory . <recipe>`.

## CI (integration)

Add a job that runs the offline checks without AWS credentials:

```yaml
- uses: opentofu/setup-opentofu@<pinned sha>   # OpenTofu 1.11.x
- run: bun install --frozen-lockfile
- run: bun scripts/cloud/src/offline-check.ts
- run: bun test scripts/cloud
```

`bun run lint` and `bun run typecheck` already cover `scripts/cloud` (Biome
and `scripts/tsconfig.json`). The root `bun run test` (Turbo) does not run
`scripts/**` tests; add `bun test scripts/cloud` there or to `just test`.

Later, a protected deployment workflow with GitHub environments
`development`, `development-plan`, `production`, `production-plan`, and
`production-approval` (required reviewers on `production` and
`production-approval`) and `id-token: write`. Creating those environments is
a repository setting outside this change.

## Services (application owners)

| Change | Why |
| --- | --- |
| Confirm the `materialize-tls` init container works with each image (`/bin/sh`, `chown`, task volume), or add PEM-from-environment support to Core, the Web SDK, and Identity | Production mTLS and database TLS read file paths |
| Close idle database pool connections after a few minutes (Core `sqlx` `idle_timeout`, Identity `pg` `idleTimeoutMillis`) and retry connects for about 30 s | Lets Aurora auto-pause in `slim` and survive resume latency |
| Use `sslmode=verify-full` with `/run/forumkit/rds-ca.pem` | `rds.force_ssl=1` |
| Include `core.svc.<env>.forumkit.internal` as a SAN in Core's server certificate | Service Connect DNS name used by Web |
| Parameterize `infrastructure/compose/postgres/init/001-roles.sh` (or a new script) for Aurora and package it as the one-off database initialization task | Separate cluster creation from role and schema setup |
| Solver and Mailer Lambda adapters, build and artifact upload with SHA-256 | Workers are gated on real artifacts |
| Mailer SES transport (after external SES production approval) | Mailer is Mailpit-only today |
| Public Identity callback design and review | `identity_public_callback` stays false until done |
| Bun span export to the Collector over TLS with the bearer token from `forumkit/<env>/o11y/ingest` | Collector endpoint is wired via `OTEL_EXPORTER_OTLP_ENDPOINT` (`https://…:4318`) |

## FK-003C (observability)

Adopt [lifecycle contract v1](lifecycle-contract.md) or propose changes. The
nine changes it needs are listed under
[Changes FK-003C needs](lifecycle-contract.md#changes-fk-003c-needs). In short:
v1 envelope, flag-based lock CLI calls, nested freeze flags, parent handle
validation through the lock object, host IDs in manifests, two secrets
instead of four, the `/usr/local/bin/forumkit-o11y` wrapper with Bun, the
`ForumKitO11yState=initialized` tag, and an `https://` Collector endpoint.
Also supply `host_user_data_base64`, `image_repository_arns`, and
`retention_controller_role_arns` (matching `version_admin_principal_arns`).

## Documentation outside this boundary

`docs/architecture/aws-target.md`, `cost-model.md`, and `fk-003.md` still say
no OpenTofu exists. The integration change should link them to
`infrastructure/opentofu/README.md` and the dated
[cost model](cost-model.md) and keep them marked proposed until a reviewed
apply.

## Repository hygiene

`.gitignore` already ignores `.terraform/`, state files, `*.tfplan`, and
`terraform.rc` under `infrastructure/opentofu`. The controller writes plans,
var files, and S3 downloads to owner-only directories under
`$XDG_RUNTIME_DIR` or `/tmp`, never into the worktree.
