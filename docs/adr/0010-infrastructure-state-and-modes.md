# ADR 0010: Account-isolated infrastructure state and operating modes

- Status: Proposed
- Date: 2026-12-05

## Context

ForumKit runs periodic events. Separate Development and Production accounts reduce the chance that development state, credentials, or operator mistakes affect production. The application, database, state backend, and observability archives have different deletion and cost lifecycles. A single stack destroy would make an idle-cost command unsafe.

## Proposal

Use shared OpenTofu modules with distinct account-specific roots and remote state for bootstrap, persistent application resources, ephemeral application runtime, persistent observability archives, and observability runtime. Use S3 state versioning, KMS encryption, native S3 locking, explicit account allow-lists, and short-lived roles. Publish only non-secret cross-state resource references through Standard SSM Parameter Store; do not grant state-file access just to retrieve a small output. Do not select production with a workspace switch.

Support `dead`, `slim`, and `live` modes. `dead` removes running application and observability EC2 instances and application ingress while retaining databases, backups, encryption keys, queues, buckets, and all state. `slim` runs one app host behind Traefik. `live` uses a pre-scaled On-Demand baseline in at least two AZs, ALB ingress, bounded scaling, and optional retryable Spot overflow in Development.

Mode transitions are idempotent and journaled. Store desired mode in a versioned per-environment control object in the bootstrap bucket, separate from the operation journal and OpenTofu resource state. Serialize Cloud and O11y mutations with one environment lock and require prior-writer fencing before any replacement resume. For `dead`, preflight observability state before draining application work; adopt only a complete verified freeze, otherwise freeze observability before removing ingress and compute. Record rollback intent before restoring the previous mode so a resumed operation cannot continue forward. Rollback to `dead` removes failed-attempt runtime and verifies the dead invariant. Production writes require a protected approval and production-specific short-lived role. `cloud-destroy` only deletes application runtime; persistent-data destruction requires a separate proposal and approval.

## Consequences

Developers can stop application compute without risking the data plane or state backend. `dead` can still incur Aurora compute if zero-ACU auto-pause is unavailable, plus storage, backups, KMS, DNS, registry, queue, audit, and archive costs. A single-host `slim` mode is not highly available. The mode transition controller, state recovery, cost reporting, Aurora version, scale limits, and production approval path remain unimplemented.

See [FK-003](../architecture/fk-003.md) for the state layout, network evaluation, cost model, and task FK-003A. The S3 locking choice follows the [OpenTofu S3 backend documentation](https://opentofu.org/docs/language/settings/backends/s3/).
