# Lifecycle contract v1 (FK-003A ↔ FK-003C)

Status: **proposed v1**. FK-003A implements its side in this branch and tests it
offline (`scripts/cloud/src/contract.test.ts`, `interface-cli.test.ts`). FK-003C
has not adopted it yet. It replaces the earlier proposals in both
`docs/interfaces.md` (FK-003A) and `infrastructure/monitoring/CONTRACT.md`
(FK-003C, read 2026-12-19 at `feat/observability-runtime-recovery` 0460220).
Where they disagreed, the resolution is listed in [Changes FK-003C needs](#changes-fk-003c-needs).

Version string: `forumkit-lifecycle/v1`. Any incompatible change bumps it, and
both sides reject unknown versions (fail closed).

## Ownership

| Concern | Owner | Other side may |
| --- | --- | --- |
| Environment lock `locks/<env>.json`, fencing | Cloud (FK-003A) | read; validate a handle it was given |
| Desired mode `environment-control/<env>.json` | Cloud | read |
| Host, volumes, IAM, SGs, SSM parameters, secret containers | Cloud (OpenTofu) | read the `o11y` boundary |
| Software on the host, freeze/backup/restore, manifests, retention | FK-003C | — |
| Secret values (ingest token, Grafana admin, TLS pair) | FK-003C provisioning procedure | Cloud never reads them |

In AWS, **only Cloud acquires the environment lock**. Every observability
mutation on the host runs as a nested operation under a Cloud owner handle.
The host role can read the lock and mode objects but cannot write them.

## Exit codes and result envelope

All lifecycle CLIs on both sides (`scripts/cloud/operation-lock`,
`scripts/cloud/environment-control`, FK-003C's CLI) use one table.

| Exit | Kind | Meaning | Caller action |
| --- | --- | --- | --- |
| 0 | `ok` | success | continue |
| 1 | `unexpected` | unexpected failure | failed phase; inspect, then recover |
| 2 | `usage` | bad arguments | fix the invocation (treated as a contract violation by Cloud) |
| 3 | `precondition` | refused before any destructive step | do not proceed; read `error.code` |
| 4 | `lock` | lock held, or this execution was fenced | stop; another execution owns the lock |
| 5 | `integrity` | verification failed; nothing destructive done | do not remove compute or cut over |
| 6 | `approval` | protected approval missing | obtain approval |
| 7 | `recoveryRequired` | recovery did not complete; intake closed; lock held | run recovery; start nothing else |
| 9 | `timeout` | a bounded wait expired | failed phase |

The **last non-empty stdout line** is the envelope. Logs go to stderr. Stdout
must stay under 16 KiB, because SSM Run Command returns only the first 24,000
characters of output.

```json
{"contract":"forumkit-lifecycle/v1","ok":true,"result":{}}
{"contract":"forumkit-lifecycle/v1","ok":false,"error":{"kind":"lock","code":"fenced","message":"..."}}
```

Cloud fails closed with `contract-violation` when the envelope is missing,
has another version, says `ok` with a non-zero exit, or names a kind whose
code differs from the exit code. Messages never contain secrets, telemetry
content, or participant data.

## Lock and mode commands (Cloud provides)

```sh
scripts/cloud/operation-lock read      --env <env> --json
scripts/cloud/operation-lock acquire   --env <env> --operation-id <id> --execution-id <id> --owner <name> --json
scripts/cloud/operation-lock assert    --env <env> --operation-id <id> --execution-id <id> --fencing-generation <n> --json
scripts/cloud/operation-lock heartbeat --env <env> (owner flags) --json
scripts/cloud/operation-lock pause     --env <env> (owner flags) --json
scripts/cloud/operation-lock release   --env <env> (owner flags) --json
scripts/cloud/operation-lock fence     --env <env> --operation-id <id> --prior-execution-id <id> \
    --execution-id <new-id> --owner <name> --confirm-prior-terminated --reason "<text>" --json
scripts/cloud/environment-control get  --env <env> --json
scripts/cloud/environment-control set  --env <env> --mode <dead|slim|live> (owner flags) --json   # Cloud only
```

- `acquire` and `fence` return the owner handle `{operation_id, execution_id, fencing_generation}`. `read` returns the lock record (schema 1, below) or `null`.
- The lock object is never deleted, so the generation only increases. Every write is an S3 conditional write.
- A `held` lock is never taken over because its lease or heartbeat expired. `fence` resumes the **same operation** only, and requires all of: the named prior execution, operator attestation, a reason of at least 10 characters, a heartbeat older than the lease and older than the 3,600 s maximum credential lifetime, and no OpenTofu `.tflock` for the environment. It writes `audit/<env>/…-fence-<op>.json`.
- IDs match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.

Lock record (`locks/<env>.json`):
`{schema:1, environment, state: held|paused|released, operation_id, execution_id, owner, fencing_generation, acquired_at, heartbeat_at, lease_seconds}`.
`owner` is a free-text label (for example `cloud` or a CI run ID), not a PID.

Mode record (`environment-control/<env>.json`):
`{schema:1, desired_mode, generation, operation_id, updated_at}`. Missing means `dead`.

### Nested validation without the Cloud CLI

The host does not carry `scripts/cloud`. A nested FK-003C operation validates
its parent by reading `s3://<control_bucket>/locks/<env>.json` and requiring
`state == "held"` and equal `operation_id`, `execution_id`, and
`fencing_generation`. It repeats the check before every destructive phase,
and exits 4 on any mismatch. That is the same rule `operation-lock assert`
applies.

## Observability commands (FK-003C provides)

Cloud runs them on the host through SSM Run Command (`AWS-RunShellScript`):

```sh
/usr/local/bin/forumkit-o11y <env> status --json
/usr/local/bin/forumkit-o11y <env> freeze --operation-id <parent-op>-o11y-freeze \
    --parent-operation-id <id> --parent-execution-id <id> --parent-fencing-generation <n> \
    --approval-ref cloud:<parent-op>:g<n> --resume-if-in-progress --json
```

- `status` result must include `in_progress_operation` (string or null) and `frozen` (`{operation_id, backup_id}` or null).
- `freeze` result must include `backup_id`, `manifest_key`, `manifest_version_id` and `manifest_sha256`. Exit 0 only after the manifest is written, read back and verified, and the runtime is stopped.
- `--resume-if-in-progress` continues an interrupted freeze with the same child operation ID instead of failing with "freeze in progress".
- `--approval-ref` is an audit reference. Cloud has already enforced the operation's approvals before it invokes a nested freeze. FK-003C records the reference but does not look it up.
- A nested operation never acquires, fences or releases the lock. On failure it restores the previous runtime (outcome `rolled_back`) or exits 7.

### Retries

| Case | Cloud behaviour |
| --- | --- |
| `status`, AWS read calls | one retry after 2 s on transport errors |
| `freeze` | never re-sent blindly. After an unknown outcome Cloud reports `o11y-recovery-required`; the operator runs `cloud-recover`, which inspects `status` and resumes with `--resume-if-in-progress` or rolls back |
| SSM `Cancelled`, `TimedOut`, `Undeliverable`, no result within timeout + 120 s | outcome unknown, so it is treated as exit 7 |
| Exit 4, 6, 7 | never retried |

Cloud maps exit codes from FK-003C as follows: 3 → `o11y-rejected`,
4 → `fenced`, 5 or 1 → `o11y-failed`, 6 → `approval-required`,
7 → `o11y-recovery-required`, 9 → `o11y-timeout`. On `o11y-recovery-required`
Cloud does **not** roll back, because a rollback would restart the host that
FK-003C is recovering. It keeps the lock and records `recovery_required`.
Every other failure rolls back to the previous mode before capacity is
removed (tested in `transition.test.ts`).

## Manifest (FK-003C writes, Cloud reads)

Version `forumkit-observability-backup/v1`, key
`forumkit-o11y/<env>/manifests/<backup-id>.json` in the archive bucket, written
once. `manifest_sha256` = SHA-256 of the canonical JSON of the manifest without
that field. Canonical JSON means keys sorted recursively and no whitespace
(test vector: `{"b":1,"a":[{"d":2,"c":"x"}]}` → `{"a":[{"c":"x","d":2}],"b":1}`).

Cloud adopts a manifest for a `dead` transition only when **all** of these hold:

1. The version and environment match. The digest matches. `kind` is `freeze`. `completion.state` is `complete` and `all_assets_verified` is true.
2. `host.instance_id` and `host.volumes[].id` are non-empty. FK-003C fills them from IMDSv2 and the instance's block device mapping.
3. Every `components.*.archive` and `object_inventories[].inventory` asset is under `forumkit-o11y/<env>/`, and `head-object --version-id` returns the recorded size.
4. Neither the instance's `LaunchTime` nor any data-volume `AttachTime` is later than `completed_at`.

Cloud reads no telemetry content.

## SSM parameters

Host-facing boundary `/forumkit/<env>/interfaces/o11y/<name>` (snake_case,
Standard tier, non-secret). Values are validated by
`modules/interface-parameters`.

| Name | Written by | Value |
| --- | --- | --- |
| `environment` | o11y-persistent | `dev` or `prod` |
| `loki_bucket`, `tempo_bucket`, `archive_bucket` | o11y-persistent | bucket names |
| `loki_kms_key_arn`, `tempo_kms_key_arn`, `archive_kms_key_arn` | o11y-persistent | currently the same key ARN |
| `archive_prefix` | o11y-persistent | `forumkit-o11y` |
| `control_bucket` | o11y-persistent | `forumkit-<env>-tfstate-<account>` |
| `ingest_token_secret_arn` | o11y-persistent | secret ARN (plain-string value) |
| `host_secret_arn` | o11y-persistent | secret ARN (JSON `{grafana_admin_password, ingest_tls_cert_pem, ingest_tls_key_pem}`) |
| `collector_private_dns` | o11y-runtime | `collector.<env>.forumkit.internal` |
| `collector_endpoint` | o11y-runtime | `https://collector.<env>.forumkit.internal:4318` |

Cloud-internal boundaries (`app-persistent`, `o11y-persistent`, …) stay
kebab-case and are not part of this contract.

## Host permissions (enforced by `modules/o11y-runtime`)

- Read and write Loki and Tempo objects. Version deletion is denied by the bucket policy.
- Archive: `PutObject`, `GetObject` and `GetObjectVersion` under `forumkit-o11y/<env>/*`, and list with that prefix. Delete is explicitly denied.
- `GetObject` on `environment-control/<env>.json` and `locks/<env>.json` only. `kms:Decrypt` on the state key only through S3 for that bucket.
- `ssm:GetParameter*` on `/forumkit/<env>/interfaces/o11y/*`. `secretsmanager:GetSecretValue` on the two o11y secrets.
- `ec2:CreateTags` on the data volume, limited to `ForumKitO11yState=initialized`.
- **Not granted:** `ec2:CreateSnapshot` (FK-003C's template asked for it). The S3 archive is the recovery point, and snapshots would add uncatalogued cost. Ask again with a use case if needed.

## Changes FK-003C needs

1. Print the v1 envelope (add `contract`), keep stdout to the envelope, and keep exit codes as they are (they already match).
2. `CloudOperationLock`: use `--env` plus the flags above. Pass `--owner`. Read `result` from the envelope. Map `takeover` to `fence` with `--prior-execution-id`, `--confirm-prior-terminated` and `--reason`, and never fence implicitly. In AWS, do not acquire at all; use the nested path.
3. Expose nested operation in the CLI (`--parent-*` flags into `Context.inheritedLock`) and add `--resume-if-in-progress`.
4. Validate the parent handle by reading `locks/<env>.json`, as described above.
5. Fill `host.instance_id` and `host.volumes` in freeze manifests, and return `manifest_key`, `manifest_version_id` and `manifest_sha256` from `freeze`.
6. Read two secrets instead of four (`ingest_token_secret_arn`, `host_secret_arn` JSON). Read `archive_bucket`, `archive_prefix` and `archive_kms_key_arn` from SSM instead of environment variables.
7. Install `/usr/local/bin/forumkit-o11y`, a wrapper that sources `/etc/forumkit-o11y/host.env` and runs the CLI with Bun. Bun is not installed by `user-data.sh.tpl` today.
8. Set `ForumKitO11yState=initialized` on the data volume before the first write.
9. Use `https://` for the Collector endpoint (TLS 1.3 plus bearer token, as C already specifies).

## Open items (both sides)

- Image delivery to a host without NAT. Cloud's position: mirror the pinned digests into ECR (`image_repository_arns`) and pull through ECR endpoints, or run observability only while `live` provides NAT. See [cost model](cost-model.md#egress-and-ingress-options).
- Scheduled backups in AWS need a Cloud-initiated nested `backup`, because the host cannot hold the lock. Not implemented.
- Lambda telemetry bridge, data-controller approval of retention, and production mTLS: unchanged from FK-003C's list.
