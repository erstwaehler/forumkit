# Bootstrap, state recovery, and migration

Status: implemented, not executed. No account has been bootstrapped.

## What bootstrap creates (per account)

`bootstrap/<development|production>` calls `modules/account-bootstrap`:

- KMS key `alias/forumkit-<env>-tfstate` with rotation.
- State bucket `forumkit-<env>-tfstate-<account>`: versioning, SSE-KMS with that key (uploads with another key are denied), Block Public Access, bucket-owner-enforced ownership, TLS-only and same-account-only bucket policy, and server access logs to `forumkit-<env>-tfstate-logs-<account>` (SSE-S3, because S3 log delivery does not support SSE-KMS targets).
- Lifecycle: abort incomplete uploads after 1 day; noncurrent versions of state, lock files, journals, and control objects expire after the approved recovery window (default 400 days); saved plans under `plans/` expire after 30 days. S3 Lifecycle filters cannot match the `.tflock` suffix, so lock-object versions follow the general recovery window. This deviates from "shorter for lock objects" and costs only bytes.
- No role used in normal operation can permanently delete versions, change versioning or lifecycle, delete the bucket, or rewrite its policy. Only the approver role can write `approvals/*`.
- GitHub OIDC provider (optional if the account already has one) and three roles with a one-hour maximum session:
  - `forumkit-<env>-plan`: `ReadOnlyAccess`, minus object data, secret values, queue messages, log events, KMS decrypt except the state key, and SSM parameters outside `/forumkit/<env>/interfaces/*`.
  - `forumkit-<env>-apply`: the lifecycle controller. It can manage only the services the modules use, only in `eu-central-1`, and only IAM roles named `forumkit-<env>-*`. It cannot create users, access keys, or key pairs, cannot destroy resources tagged `Lifecycle=persistent|bootstrap`, cannot delete this environment's buckets or object versions, cannot change the bootstrap roles, and cannot write approvals.
  - `forumkit-<env>-approver`: writes `approvals/<env>/*` only.
- Trust: GitHub subjects `repo:<owner>/<repo>:environment:<development|production>` (apply), `...-plan`, and `...-approval`. Production apply trusts only the protected `production` GitHub environment, whose required reviewers are the protected approval. Development may also trust named IAM Identity Center operator roles that set a source identity. IAM users are rejected.

Creating the GitHub environments and required reviewers is an external
repository setting and is not changed by this work.

## First run

Requires short-lived administrator credentials for the target account (for
example an IAM Identity Center admin session), never root or IAM user keys,
and a committed, clean tree.

1. Put the account ID in `infrastructure/opentofu/accounts.json` and commit it. Development and Production must differ.
2. `just cloud-bootstrap dev`. The controller verifies the caller account, copies `infrastructure/opentofu` into an owner-only temporary directory, adds a local-backend override there (never in the repository), plans, runs the policy check, and prints a digest bound to environment, account, region, source commit, and the plan file hash.
3. Review with the printed `tofu show` command, then rerun with `--approve <digest> --plan-dir <dir>`. Production also needs `--break-glass-reason "<change id and reason>"`.
4. The controller applies the saved plan, migrates the local state to `s3://forumkit-<env>-tfstate-<account>/bootstrap/eu-central-1/terraform.tfstate` with `init -migrate-state`, pulls the remote state, and verifies its lineage and serial against the local copy. It writes an audit record under `audit/<env>/`, then deletes the temporary directory. If verification fails, the local copy is kept at the printed path and nothing is deleted.
5. Record the state key ARN from the bootstrap output in `accounts.json` (`state_kms_key_arn`), commit, and only then run environment roots.

Bootstrap has no destroy command.

## Later bootstrap changes

When the bucket exists, `cloud-bootstrap` plans against the remote backend
and applies only an explicitly approved digest. Because it changes the
account's guard rails, it always needs explicit approval and, in production,
a break-glass reason. It runs under administrator credentials because the
apply role is denied changes to the bootstrap roles.

## Environment roots

Each root uses a partial `backend "s3"` block with `use_lockfile = true` and
`encrypt = true`. The controller supplies `bucket`, `key`
(`<env>/eu-central-1/<root>/terraform.tfstate`), `region`, and `kms_key_id`
for the verified account. Roots never use workspaces; a test rejects
`terraform.workspace` and non-S3 backends. Each root checks `account_id`,
`region`, `expected_environment`, the role name, and the caller account in
preconditions, and the AWS provider pins `allowed_account_ids`.

## Recovery

| Situation | Procedure |
| --- | --- |
| Corrupted or wrong state version | List versions with `aws s3api list-object-versions --prefix <key>`, download the last good version, inspect it offline, and restore it as the current version with `put-object` while holding the environment lock. Record an audit entry. Never edit state by hand. |
| Stale OpenTofu lock file (`.tflock`) | Only after the environment lock is fenced (below) and no apply is running: `tofu force-unlock` with the lock ID from the error. |
| Interrupted controller (environment lock held) | Wait until the prior execution's credentials have expired (one-hour maximum session) or revoke its sessions. Then run `just cloud <env> <mode> --resume <op> --fence-execution <id> --confirm-prior-terminated --reason "<why>"` to continue forward, or `just cloud-recover <env> --fence-execution ...` to roll back. Fencing writes an audit record and increases the fencing generation so the old execution can no longer write. |
| Deleted state object | Versioning keeps the previous version; remove the delete marker. |
| Lost KMS key access | The key has a 30-day deletion window and the apply role cannot schedule deletion. Restore access through the account administrator. |
| Lost bucket | Not recoverable from this repository. Treat as an incident: import resources into a new bootstrap only with a reviewed import plan. |

## Migration

To move state (new key layout, bucket, or account split):

1. Acquire the environment lock through `scripts/cloud/operation-lock acquire`.
2. For each root: `tofu init -migrate-state` with the new `-backend-config` values, then `tofu state pull` and compare lineage and serial with the old copy.
3. Keep the old objects (versioned) until every root has planned with no changes against the new backend.
4. Release the lock and record the migration in `audit/<env>/`.
