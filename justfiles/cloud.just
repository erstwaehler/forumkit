# FK-003A AWS lifecycle recipes.
#
# Not imported by the root Justfile yet (integration owns that). Until then:
#   just --justfile justfiles/cloud.just --working-directory . cloud-status dev
#
# Every mutating recipe plans first and requires an explicit approval of each
# plan digest. There is no auto-approve. `cloud-destroy` reconciles application
# runtime to dead only; it never deletes persistent data, keys, backups, or state.

set shell := ["bash", "-euo", "pipefail", "-c"]

cloud_cli := "scripts/cloud/cloud"

# One-time per-account state backend, roles, and audit logging.
cloud-bootstrap env *args:
    {{cloud_cli}} bootstrap {{env}} {{args}}

# Reconcile an environment to dead, slim, or live.
cloud env mode *args:
    {{cloud_cli}} apply {{env}} {{mode}} {{args}}

# Read-only: desired vs observed mode, operation phase, residual billable resources.
cloud-status env *args:
    {{cloud_cli}} status {{env}} {{args}}

# Runtime-only reconciliation to dead (application and observability runtime).
cloud-destroy env *args:
    {{cloud_cli}} destroy {{env}} {{args}}

# Fence an interrupted controller and roll back to the previous mode.
cloud-recover env *args:
    {{cloud_cli}} recover {{env}} {{args}}

# Production approver only: approve one plan digest of one operation.
cloud-approve env operation digest *args:
    {{cloud_cli}} approve {{env}} {{operation}} {{digest}} {{args}}

# Offline: fmt, validate, and mocked plans for every module and root. No AWS credentials are used.
cloud-check:
    bun scripts/cloud/src/offline-check.ts
    bun test scripts/cloud
