set dotenv-load := true
set shell := ["bash", "-euo", "pipefail", "-c"]

# FK-003D: one root entry point for the three lifecycles.
#   Native development (FK-003B): `just local-setup`, `just dev [service]`, `just dev-list|dev-logs|dev-down|dev-clean|dev-down-all`.
#   Compose development (previous default): `just dev-compose`, `just dev-compose-email`, `just dev-compose-observe`.
#   Cloud lifecycle (FK-003A): `just cloud-check` (offline); mutating cloud recipes need a reviewed plan and approval.
#   Observability (FK-003C, optional): `just o11y dev up|down|status|...`, `just o11y test`, `just o11y validate`.
# The native runner builds each child environment from an allowlist, so the `.env` loaded here does not reach it.
import 'justfiles/local.just'
import 'justfiles/cloud.just'
mod o11y 'justfiles/o11y.just'

default:
    @just --list

setup:
    if [ ! -f .env ]; then cp .env.example .env; fi
    bun install --frozen-lockfile
    cargo fetch --locked

dev-compose:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core up --build

dev-compose-email:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core --profile email up --build

dev-compose-observe:
    OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 scripts/compose.sh -f infrastructure/compose/compose.yml --profile core --profile observability up --build

down:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core --profile email --profile solver --profile observability down

build:
    bun run build
    cargo build --workspace --locked

containers:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core build

check:
    bun run lint
    bun run typecheck
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets --locked -- -D warnings
    bun run proto:lint
    bun run proto:check-generated

test:
    bun run test
    cargo test --workspace --locked
    just test-lifecycle

# Offline lifecycle suites (no AWS, no containers): native runner, cloud controller, observability, and the
# cross-component freeze/teardown contract (forumkit-lifecycle/v1). Live-PostgreSQL native tests skip without initdb.
test-lifecycle:
    bun test tests/local-dev
    bun test scripts/cloud
    bun test scripts/o11y/test
    bun test tests/lifecycle

integration:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core run --rm database-bootstrap
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core run --rm database-bootstrap
    scripts/apply-postgres-boundaries.sh
    bun run --cwd services/identity build
    CORE_MIGRATION_DATABASE_URL=postgres://forumkit_core_migrator:${CORE_MIGRATION_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_core APP_ENV=test cargo run --locked -p forumkit-core -- migrate
    cargo build --locked -p forumkit-core
    CORE_DATABASE_URL=postgres://forumkit_core_app:${CORE_APP_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_core APP_ENV=test bun run grpc:smoke
    IDENTITY_MIGRATION_DATABASE_URL=postgres://forumkit_identity_migrator:${IDENTITY_MIGRATION_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_identity APP_ENV=test BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET} BETTER_AUTH_URL=${BETTER_AUTH_URL} TRUSTED_ORIGIN=${TRUSTED_ORIGIN} bun run --cwd services/identity migrate
    IDENTITY_DATABASE_URL=postgres://forumkit_identity_app:${IDENTITY_APP_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_identity APP_ENV=test BETTER_AUTH_URL=http://127.0.0.1:3011 TRUSTED_ORIGIN=http://127.0.0.1:3000 bun tests/integration/identity-smoke.ts
    CORE_DATABASE_URL=postgres://forumkit_core_app:${CORE_APP_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_core IDENTITY_DATABASE_URL=postgres://forumkit_identity_app:${IDENTITY_APP_DB_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/forumkit_identity bun run --cwd services/identity database-boundaries:smoke

generate:
    bun run proto:generate
    cargo check -p forumkit-proto --locked

proto-breaking:
    bun run proto:breaking

migrate:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core run --rm database-bootstrap
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core run --rm core-migrate
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core run --rm identity-migrate

logs:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core logs --follow

smoke:
    test -n "${K6_BASE_URL:-}" || { echo 'Set K6_BASE_URL to an explicit local or authorized test URL.' >&2; exit 2; }
    case "$K6_BASE_URL" in http://localhost:*|http://127.0.0.1:*|http://\[::1\]:*|http://*.localhost:*|https://*.localhost:*) ;; *) test "${K6_AUTHORIZED_TARGET:-false}" = true || { echo 'Non-local load targets require K6_AUTHORIZED_TARGET=true.' >&2; exit 2; } ;; esac
    bun run e2e
    scripts/run-k6.sh
