# FK-003B native runner, imported by the root Justfile (FK-003D): `just local-setup`, `just dev`.
# Recipes run from the repository root. The root loads `.env` for the Compose recipes; the native runner ignores it
# because it builds every child environment from an allowlist (scripts/local-dev/model.ts baseEnvironment).

# Optional flags: --reconfigure-admin (replace saved admin settings from FK_LOCAL_PG*), --rotate-secrets
local-setup *flags:
    scripts/local-dev/run setup {{flags}}

dev service='stack':
    scripts/local-dev/run dev {{quote(service)}}

dev-list:
    scripts/local-dev/run list

dev-logs:
    scripts/local-dev/run logs

dev-down:
    scripts/local-dev/run down

dev-clean confirmation='':
    scripts/local-dev/run clean {{quote(confirmation)}}

dev-down-all:
    scripts/local-dev/run down-all

# Optional trace export from Core/Solver/Mailer to the local observability stack (`just o11y dev up` first).
# Explicit and per worktree; restart the services after changing it.
dev-telemetry action='status':
    bun --no-env-file scripts/local-dev/telemetry.ts {{quote(action)}}

# Synthetic telemetry canary: one GetServiceInfo call with a fresh trace ID, then wait for that trace in Tempo.
dev-telemetry-canary:
    bun --no-env-file tests/canary/telemetry-canary.ts
