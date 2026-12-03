set dotenv-load := true
set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

setup:
    if [ ! -f .env ]; then cp .env.example .env; fi
    bun install --frozen-lockfile
    cargo fetch --locked

dev:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core up --build

dev-email:
    scripts/compose.sh -f infrastructure/compose/compose.yml --profile core --profile email up --build

dev-observe:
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
