# First Development bootstrap and plan (proposal)

Status: **proposed, not executed.** Nothing here has been run against AWS.
Running it is a separate milestone that needs explicit maintainer
authorization. Production is out of scope.

## Goal and stopping point

Create the Development account's bootstrap (state backend, keys, roles) and
then the `dead` baseline (persistent application and observability storage
only). **Stop there.** `slim` and `live` need the application prerequisites
listed below, which do not exist yet.

## Allowlists (all must agree, or nothing runs)

| Guard | Where | Value |
| --- | --- | --- |
| Account | `infrastructure/opentofu/accounts.json` → `environments.dev.account_id`; provider `allowed_account_ids`; root `account_id` precondition; `sts get-caller-identity` check in the controller | The Development account ID only. It must differ from Production's. |
| Region | `accounts.json` `region`; root `region` validation; apply-role `aws:RequestedRegion` deny | `eu-central-1` |
| Environment | root `expected_environment` precondition; separate state keys per root | `dev` |
| Roles | `role_arn` validation `forumkit-dev-(plan\|apply)`; one-hour sessions | Bootstrap runs under an IAM Identity Center administrator session (never root, never IAM user keys) |
| Source | the controller refuses a dirty tree and binds the commit into every plan digest | a reviewed commit |

## Required inputs

1. The Development account ID, committed in `accounts.json` on a reviewed branch.
2. An IAM Identity Center permission set with administrator access to that account only, and a named AWS CLI profile for it. Credentials come from `aws sso login`. Do not use the shell's `tofu` wrapper: the controller calls `/usr/bin/tofu` directly (override with `FORUMKIT_TOFU`).
3. The GitHub owner/repository for the OIDC trust (bootstrap variables). The GitHub environments are optional for this step.
4. An AWS Budgets alert on the Development account (for example USD 25 per month) created by the account owner **before** the first apply. Not managed here.
5. Tools: OpenTofu 1.11.x at `/usr/bin/tofu`, AWS CLI v2 with `--if-match` support (2.43.2 or later was checked), Bun.

No images, secrets, certificates, or hostnames are needed for `dead`.

## Exact sequence

```sh
# 0. Offline gate (no credentials)
just --justfile justfiles/cloud.just --working-directory . cloud-check

# 1. Credentials for the Development account only
aws sso login --profile forumkit-dev-admin
export AWS_PROFILE=forumkit-dev-admin AWS_REGION=eu-central-1
aws sts get-caller-identity          # must print the Development account ID

# 2. Bootstrap: plan only (prints a digest and the plan directory)
scripts/cloud/cloud bootstrap dev
#    Review with the printed `tofu show` command, then apply exactly that plan:
scripts/cloud/cloud bootstrap dev --approve <digest> --plan-dir <dir>

# 3. Record the state key ARN printed by bootstrap in accounts.json
#    (environments.dev.state_kms_key_arn), commit, and get it reviewed.

# 4. Read-only check
scripts/cloud/cloud status dev

# 5. dead baseline: plans app-persistent and o11y-persistent, prints digests
scripts/cloud/cloud apply dev dead
scripts/cloud/cloud apply dev dead --resume <operation-id> --approve <digest> [--approve <digest>]
```

Before approving, review every plan for: no public database or gRPC port, no
IAM user or access key, no `*_secret_version`, deletion protection on Aurora,
and tags `Project/Environment/ManagedBy/Lifecycle` on every resource. The
controller's policy check rejects the first four automatically.

## Expected charges

These come from the [cost model](cost-model.md), using prices published
2026-12-10 to 2026-12-19, in USD.

| Step | Recurring | Notes |
| --- | --- | --- |
| Bootstrap | ≈ 1.00 per month (state KMS key) plus cents of S3 | The GitHub OIDC provider and IAM roles have no charge |
| `dead` baseline | ≈ 12.60 per month plus Aurora wake time | 2 more KMS keys, about 14 secret containers (values are written later; AWS bills a secret from creation), a private zone, 30 GB observability volume, 1 GB Aurora storage. There is no host root volume yet |
| Aurora right after creation | ≈ 0.07 per hour until it auto-pauses | 0.5 ACU until the 300 s pause delay passes with no connections |

Day-one total: about 1.00 + 12.60 per month, so under 0.50 per day. With
recommendation A + B from the cost model this drops to ≈ 7.90 per month.
Nothing bills hourly once Aurora pauses.

## Verification after apply

1. `scripts/cloud/cloud status dev`: desired `dead`, observed `dead`, no EC2 instances, no NAT, no load balancer, no public IPv4, Aurora paused or pausing.
2. `aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=forumkit` lists only `Lifecycle=bootstrap|persistent` resources.
3. Re-run `scripts/cloud/cloud apply dev dead`: no changes and no approval prompt.
4. Next day: Cost Explorer for the account, grouped by service, should match the table above.
5. State bucket: versioning enabled, objects encrypted with the state key, `locks/dev.json` shows `released`.

## Teardown

- **Runtime:** `just cloud-destroy dev` reconciles to `dead`. On the day-one baseline this is a no-op.
- **Persistent resources** (Aurora, buckets, keys, volume): not automated, by design. The apply role cannot destroy `Lifecycle=persistent` resources. Removing them is a manual administrator procedure with typed confirmation. A planned Development-only command is option E in the cost model.
  1. Confirm no real data exists; Development must never hold participant data.
  2. Disable Aurora deletion protection and delete the cluster with a final snapshot.
  3. Empty and delete the versioned buckets.
  4. Schedule the KMS keys for deletion (7 to 30 days; not billed while pending). This is irreversible once the window ends.
  5. Mark secrets for deletion (not billed while marked).
- Bootstrap has no destroy command. Removing it means deleting the state bucket after every root is gone.

## Application dependencies (block `slim` and `live`, not `dead`)

| Dependency | Status |
| --- | --- |
| Images pushed to ECR by digest (Web, Identity, Core, Traefik), `linux/arm64` | not built or pushed |
| Database role and schema initialization task (from `infrastructure/compose/postgres/init/001-roles.sh`) | not implemented |
| Idle pool timeouts in Core (`sqlx`) and Identity (`pg`) so Aurora can pause | not implemented |
| `materialize-tls` init container verified against each image, or PEM support in the services | not verified |
| Solver and Mailer Lambda adapters and artifacts | not implemented; workers stay disabled |
| SES transport and external approval | not implemented; Mailpit only |
| Public Identity callback review | not done; `identity_public_callback=false` |
| Bun trace export to the Collector over TLS with the ingest token | not implemented |
| FK-003C adoption of [lifecycle contract v1](lifecycle-contract.md) | proposed only; until it lands, any `dead` transition with observability data is rejected (fail closed) |
