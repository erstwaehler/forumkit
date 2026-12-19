# Self-hosted observability lifecycle (FK-003C). Optional: nothing here is part of `just dev`.
#
# The root Justfile adopts this file in a later integration change with:
#     mod o11y 'justfiles/o11y.just'
# after which `just o11y dev up` works. Until then run it directly:
#     just --justfile justfiles/o11y.just dev up
#
# `dev` runs the local stack with a filesystem archive that simulates S3. `prod` is plan-only in FK-003C
# (no AWS access): add --dry-run; mutations without it exit 3 (prod_execution_pending) or 6 (no approval).

set shell := ["bash", "-euo", "pipefail", "-c"]

root := justfile_directory() / ".."
cli := root / "scripts/o11y/src/cli.ts"

default:
    @just --justfile {{justfile()}} --list

# Lifecycle: up | down | backup | freeze | restore --manifest <id> | recover | status | cutover --restore-id <id> | retire
dev action *args:
    bun {{cli}} dev {{action}} {{args}}

# Protected production operations; requires explicit O11Y_ACCOUNT_ID/O11Y_REGION/O11Y_ARCHIVE_BUCKET/O11Y_KMS_KEY_ARN,
# --operation-id and, for mutations, --approval-ref. Currently plan-only (--dry-run).
prod action *args:
    bun {{cli}} prod {{action}} {{args}}

# Validate every config, rule, dashboard JSON and compose file with the pinned images (no stack required).
validate:
    {{root}}/scripts/o11y/validate.sh

# Unit tests (fakes only; no containers).
test:
    bun test {{root}}/scripts/o11y/test

# Backup/restore drill against the real local stack with synthetic data (needs podman or docker).
drill:
    O11Y_PORT_OFFSET=1000 bun {{root}}/scripts/o11y/src/drill.ts

# TLS 1.3/mTLS/token ingestion test of the pinned Collector (needs podman, curl, openssl, jq; ports 34317/34318/34133).
tls-check:
    {{root}}/scripts/o11y/tls-check.sh

# S3 adapter + staged-restore integration tests against a LOCAL S3-compatible service (moto, loopback only; no AWS).
# First run installs the pinned moto into a cache venv (needs PyPI access once). Slow: every request spawns the aws CLI.
s3-test *args:
    {{root}}/scripts/o11y/s3-local-test.sh {{args}}

# Kill a real lifecycle process mid-operation and prove resume/recover on the real local stack (needs podman or docker).
crash-drill:
    O11Y_PORT_OFFSET=1000 bun {{root}}/scripts/o11y/src/crash-drill.ts

# Measures token and server-certificate rotation without a restart on the pinned Collector (ports 34417/34418/34433).
rotation-check:
    {{root}}/scripts/o11y/rotation-check.sh

# Builds the host release artifact: compiled lifecycle executables (no Bun on the host) + the runtime config tree.
release *args:
    {{root}}/scripts/o11y/release.sh {{args}}
