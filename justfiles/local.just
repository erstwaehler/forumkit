# Direct invocation until root integration: just --justfile justfiles/local.just dev
set working-directory := '..'
set dotenv-load := false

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
