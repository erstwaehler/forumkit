# Lifecycle contract v1 (FK-003A ↔ FK-003C)

Status: **proposed v1**. FK-003A implements its side in this branch and tests it
offline (`contract.test.ts`, `interface-cli.test.ts`, `adapters/o11y.test.ts`).
FK-003C adopted the earlier syntax of the lock commands and implemented the
controller below; its lock adapter still has to move to the v1 syntax (see
[Verified against FK-003C](#verified-against-fk-003c-2026-12-19)). It replaces the earlier proposals in both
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

Every lifecycle command on both sides (`scripts/cloud/operation-lock`,
`scripts/cloud/environment-control`, FK-003C's `scripts/o11y/controller`) uses
one exit-code table.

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

**Output format.** The Cloud-provided commands (`operation-lock`,
`environment-control`) print the envelope below as the last non-empty stdout
line; logs go to stderr. FK-003C's controller predates it and keeps its own
format, which Cloud also accepts: on exit 0 stdout is one JSON result document;
on any other exit the last stderr line is
`{"error": <code>, "kind": <exit kind>, "message": <text>}`. Either way the exit
code and the reported kind must agree. Stdout must stay under 16 KiB, because
SSM Run Command returns only the first 24,000 characters of output.

```json
{"contract":"forumkit-lifecycle/v1","ok":true,"result":{}}
{"contract":"forumkit-lifecycle/v1","ok":false,"error":{"kind":"lock","code":"fenced","message":"..."}}
```

Cloud fails closed with `contract-violation` when the envelope or error document
is missing, has another version, says `ok` with a non-zero exit, or names a
kind whose code differs from the exit code (including shell and SSM failure
codes such as 127 or 255). Messages never contain secrets, telemetry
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

## Observability controller (FK-003C provides)

`scripts/o11y/controller <verb> --env <env> ...`, implemented by FK-003C. In
AWS, Cloud runs it on the host through SSM Run Command
(`AWS-RunShellScript`) as
`env O11Y_INSTANCE_ID=<i-…> O11Y_VOLUME_IDS=<vol-…> /opt/forumkit-o11y/scripts/o11y/controller <verb> …`.
Cloud takes both IDs from EC2 and validates their shape before they reach a
shell.

| Verb | Flags | Result document |
| --- | --- | --- |
| `inspect` | `--env <env> --json` | `O11yObservation`. Cloud reads only `inProgressFreeze` from it, and only while the host is running; everything else Cloud observes itself, so it works with a stopped or absent host. |
| `freeze` | `--env <env> --operation-id <id> --execution-id <id> --fencing-generation <n> --json` | `O11yManifest` of the new manifest. The handle is the **parent** (Cloud) owner handle. |
| `verify-manifest` | `--env <env> --manifest-id <id> --json` | `{verified, reason}`: re-downloads and re-hashes the assets. |

- `freeze` exits 0 only after the manifest is written, read back and verified and the runtime is removed. The EC2 instance keeps running until Cloud stops it.
- A nested operation never acquires, fences or releases the lock. It verifies the parent handle before every phase and exits 4 on any mismatch.
- `freeze` is idempotent per parent operation: the child is `freeze-<parent operation>`, a repeat returns the same manifest, and a failed attempt is retried as `freeze-<parent>.a2`. This replaces the `--resume-if-in-progress` flag in the first draft of this document.
- Cloud does not look the approval up for nested operations. It has already enforced the operation's approvals before invoking a freeze.
- `recover` exists only on the host. When a freeze ends in exit 7, an operator runs it there; `cloud-recover` does not invoke it.

### Production gate

The controller answers `--env prod` with exit 3 and `prod_execution_pending`.
Cloud reports exactly that pair as `o11y-unavailable`:

- `inspect` still answers from read-only AWS calls (`inProgressFreeze` is then unknown, treated as none; a running host is frozen next, and that fails closed).
- `freeze` fails with `o11y-unavailable`, so the transition rolls back before capacity is removed.
- Any other exit 3 is `o11y-rejected`.

### Retries

| Case | Cloud behaviour |
| --- | --- |
| `inspect`, `verify-manifest`, AWS read calls | one retry after 2 s on transport errors |
| `freeze` | never re-sent blindly. After an unknown outcome Cloud reports `o11y-recovery-required` |
| SSM `Cancelled`, `TimedOut`, `Terminated`, `Cancelling`, no final status within timeout + 120 s | outcome unknown: treated as exit 7 for `freeze` |
| SSM `Undeliverable`, `DeliveryTimedOut`, `InvalidPlatform`, `AccessDenied` | the command never ran: `o11y-failed`, then rollback |
| Exit 4, 6, 7 | never retried |

Cloud maps exit codes from FK-003C as follows: 3 → `o11y-rejected`
(`prod_execution_pending` → `o11y-unavailable`), 4 → `fenced`, 5 or 1 →
`o11y-failed`, 6 → `approval-required`, 7 → `o11y-recovery-required`,
9 → `o11y-timeout`. On `o11y-recovery-required` Cloud does **not** roll back,
because a rollback would restart the host that FK-003C is recovering. It keeps
the lock and records `recovery_required`. Every other failure rolls back to the
previous mode before capacity is removed (tested in `transition.test.ts`).

After a freeze Cloud does not trust the controller's reply alone. It reads the
manifest back from the archive and requires that it is complete, digest-valid,
and names the running instance and its data volume. Then it calls
`verify-manifest` on the still-running host. Adopting an already stopped host
has only Cloud's own checks (see below).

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

Cloud reads no telemetry content. Limitation: when Cloud adopts a manifest of a host that is
already stopped, nothing can run the controller, so the byte-level `verify-manifest` is skipped
and only the four checks above apply.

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

## Verified against FK-003C (2026-12-19)

FK-003C's branch `feat/observability-runtime-recovery` at `6bd2780` was read,
not edited. Its `contract.test.ts` groups `cloud lock adapter` (8 cases) and
`per-phase fencing` (2 cases) were run against FK-003A's real `operation-lock`
command code (argument parsing, envelope, exit codes, `lock.ts`) over a
directory-backed store (`scripts/cloud/src/testing/file-store-cli.ts`), because
the real S3 adapter cannot run offline. Only the fixture was swapped.

| Run | Result |
| --- | --- |
| Their tests with their stand-in | 24 of 24 pass |
| Their adapter unchanged against the real CLI | the 6 cases that call the lock fail with `cloud_lock_unavailable` (fail closed); the 2 "unavailable" cases pass |
| Their adapter changed to the v1 syntax below, against the real CLI | all 24 of 24 pass (88 s, mostly process start-up of three nested Bun runs per call) |

The first-run failures are syntax only. Their adapter targets the first
published CLI; v1 supersedes it:

| Their adapter sends | v1 |
| --- | --- |
| `operation-lock acquire dev --operation-id X --owner Y` | `operation-lock acquire --env dev --operation-id X --execution-id E --owner Y --json` (the caller chooses the execution ID, and the handle echoes it) |
| `status dev` | `read --env dev --json` |
| `assert\|heartbeat\|release dev --owner-handle '<json>'` | the same commands with `--operation-id X --execution-id E --fencing-generation N` |
| `fence dev --prior-execution P --owner Y …` | `fence --env dev --operation-id X --prior-execution-id P --execution-id E --owner Y --confirm-prior-terminated --reason R --json` |
| errors as `{"error": …}` on stderr, exit 1 | envelope on stdout; the exit code follows the table (4 for held and fenced, 3 for an unproven fence) |

One behaviour changed on this side because of their test "does not adopt a lock
that belongs to a different operation": `fence` now takes `--operation-id` and
refuses with `lock-held` (exit 4) **before writing anything** when the held lock
belongs to another operation. Their adapter previously fenced first and checked
afterwards.

The exact adapter change is about 135 diff lines in `CloudOperationLock`
(`call`, `read`, `acquire`, `takeover`, `assertOwned`, `release`, plus one
`ownerFlags` helper). It was applied to a scratch copy only; FK-003C applies it
in its own worktree. The diff, checked with `git apply --check` against
`6bd2780`, is [patches/fk-003c-cloud-lock-adapter-v1.diff](patches/fk-003c-cloud-lock-adapter-v1.diff).

`scripts/o11y/controller` was also probed offline: `inspect --env dev` returns a
document that Cloud parses, `verify-manifest` returns `manifest_missing` for an
unknown ID, and `--env prod` returns exit 3 `prod_execution_pending`.
Cloud's adapter run against that real controller (local transport, Development
only) reaches `freeze` with the right flags and gets `fenced` (exit 4), because
the controller's entry point still wires a local lock rather than the Cloud
lock, so a full freeze was not exercised.

## Remaining dependencies

| Owner | Item |
| --- | --- |
| FK-003C | Adapt `CloudOperationLock` to the v1 syntax above, and wire `controller-cli.ts` to the Cloud lock through `NestedOwnerLock` for non-local environments. Until then production stays `prod_execution_pending`. |
| FK-003C / host | The host has no `scripts/cloud`: the release artifact carries only `infrastructure/observability` and `scripts/o11y`. The parent handle must be verified either by shipping `scripts/cloud` and `infrastructure/opentofu/accounts.json` in the artifact, or by reading `locks/<env>.json` directly (the host role may read it). Decide one. |
| FK-003C / host | `user-data.sh.tpl` does not install Bun, and nothing creates `/opt/forumkit-o11y/scripts/o11y/controller` unless the artifact holds a pinned Bun. User data is supplied through `host_user_data_base64`, which FK-003A does not author. |
| FK-003A | The SSM transport and everything above it are exercised only against a fake `aws` binary. First use against AWS needs a separately authorized dev run. |
| FK-003A / FK-003C | Byte-level `verify-manifest` for adopting an already stopped host needs a Cloud-launched verifier with archive access. Not designed. |
| FK-003A | Scheduled backups from the host need a Cloud-initiated nested `backup`. Not implemented. |
| FK-003A | Each fenced phase costs two Cloud lock calls (`assert`, `heartbeat`), each a process start plus S3 reads. Measure before real use. |

## Open items (both sides)

- Image delivery to a host without NAT. Cloud's position: mirror the pinned digests into ECR (`image_repository_arns`) and pull through ECR endpoints, or run observability only while `live` provides NAT. See [cost model](cost-model.md#egress-and-ingress-options).
- Lambda telemetry bridge, data-controller approval of retention, and production mTLS: unchanged from FK-003C's list.
