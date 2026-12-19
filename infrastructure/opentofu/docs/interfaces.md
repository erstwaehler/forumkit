# Shared interfaces (FK-003A ↔ FK-003C ↔ integration)

Status: implemented by FK-003A. FK-003C has not consumed them yet; the O11y
controller contract below is a proposal for FK-003C to accept or amend.

## SSM interface contract

Non-secret cross-root references are Standard SSM `String` parameters:

```text
/forumkit/<env>/interfaces/<boundary>/<name>
```

`modules/interface-parameters` writes them and rejects any value that is not
an ID, ARN, private DNS name, port, AZ, ECR repository URL, SQS URL, or
`dead|slim|live|true|false` (tested with a connection string, PEM, and free
text). Consumers read a whole boundary path with `aws_ssm_parameters_by_path`.
No root reads another root's state. Published names:

| Boundary | Names |
| --- | --- |
| `app-persistent` | `vpc-id`, `availability-zones`, `public-subnet-ids`, `app-subnet-ids`, `data-subnet-ids`, `app-route-table-ids`, `private-zone-id`, `private-zone-name`, `sg-app-host`, `sg-web`, `sg-identity`, `sg-core`, `sg-database`, `port-*`, `kms-key-arn`, `job-data-bucket(-arn)`, `artifacts-bucket`, `ecr-<svc>-url`, `ecr-<svc>-arn`, `log-group-<svc>`, `queue-<q>-arn`, `queue-<q>-url`, `worker-<w>-role-arn`, `db-cluster-arn`, `db-writer-endpoint`, `db-secret-<role>-arn` |
| `app-runtime` | `cluster-name`, `cluster-arn`, `service-namespace-arn`, `mode`, `ingress-enabled`, `consumers-enabled`, `primary-app-az`, `egress-endpoints-ready` |
| `o11y-persistent` | `kms-key-arn`, `loki-bucket(-arn)`, `tempo-bucket(-arn)`, `backups-bucket(-arn)`, `data-volume-id`, `availability-zone` |
| `o11y-runtime` | `collector-sg-id`, `collector-dns-name`, `collector-otlp-http-endpoint`, `host-role-arn`, `instance-id` (when a host exists) |

Lists are comma-joined. Secret ARNs are references only; values never appear.

## Tags

Every resource gets `Project=forumkit`, `Environment=dev|prod`,
`ManagedBy=opentofu`, and `Lifecycle=bootstrap|persistent|runtime` through
provider default tags. Instances and volumes launched by Auto Scaling get the
same tags through the launch template. No tag holds event, school, or
participant data.

## environment-control

`environment-control/<env>.json` in the state bucket, schema v1:
`{schema, desired_mode, generation, operation_id, updated_at}`.

```sh
scripts/cloud/environment-control get <env>                  # FK-003C may call
scripts/cloud/environment-control set <env> <mode> --owner-handle '<json>'   # Cloud only
```

`set` verifies that the handle currently owns the environment lock and writes
with `If-Match` on the previous ETag (`If-None-Match: *` for the first write).
A missing record means `dead`.

## operation-lock

`locks/<env>.json`, schema 1:
`{schema, environment, state: held|paused|released, operation_id, execution_id, owner, fencing_generation, acquired_at, heartbeat_at, lease_seconds}`.

```sh
scripts/cloud/operation-lock status <env>
scripts/cloud/operation-lock acquire <env> --operation-id <id> --owner <name>   # prints owner handle JSON
scripts/cloud/operation-lock assert|heartbeat|pause|release <env> --owner-handle '<json>'
scripts/cloud/operation-lock fence <env> --prior-execution <id> --owner <name> --confirm-prior-terminated --reason <text>
```

- The object is never deleted, so the fencing generation increases monotonically.
- All writes are conditional (`If-None-Match: *` or `If-Match`).
- `held` is never taken over by another operation, however old the heartbeat.
- `paused` (clean stop, for example awaiting approval) can be resumed only by the same operation, with a new generation.
- `fence` requires the named prior execution, an operator attestation, an expired lease, at least 3,600 s since the last heartbeat (the controller role's maximum session, so the old credentials are expired), and no OpenTofu `.tflock` object for the environment. It writes `audit/<env>/<time>-fence-<op>.json`.
- Every side effect checks `assert` first; a fenced execution exits without writing.

Owner handle (passed by Cloud to a nested freeze):
`{"operation_id": "...", "execution_id": "...", "fencing_generation": n}`.
A child validates it with `assert` and never acquires or releases the lock.

## O11y controller contract (proposed for FK-003C)

Cloud calls `scripts/o11y/controller` when it exists:

| Command | Output (JSON) |
| --- | --- |
| `inspect --env <env> --json` | `O11yObservation`: `host` (`absent|stopped|running`), `instanceId`, `volumeIds`, `dataVolumeState` (`empty|initialized|unknown`), `telemetryObjects`, `manifests[] {id, operationId, instanceId, volumeIds, complete, verified}`, `inProgressFreeze {operationId, parentOperationId} | null`, `startedSinceLatestManifest` |
| `freeze --env <env> --operation-id <id> --execution-id <id> --fencing-generation <n> --json` | The verified manifest after the host is stopped. Resumes the same operation if one is in progress. |
| `verify-manifest --env <env> --manifest-id <id> --json` | `{"verified": true|false}` |

Until it exists, Cloud inspects through read-only AWS calls and fails closed
on any freeze. That fallback treats any existing manifest as unverified, so it
can only record a no-data skip or reject.

FK-003A's `dead` decision rules (`scripts/cloud/src/o11y.ts`):

1. An in-progress freeze is resumed with the Cloud owner handle.
2. A running host is frozen (nested) before capacity is removed.
3. A stopped host is adopted only when a complete, verified manifest matches its instance and volume IDs and no start or reattachment happened since.
4. No-data skip: Development with a stopped or absent host, or any environment with no host at all, and `ForumKitO11yState=empty` on the data volume, no Loki/Tempo object versions, and no manifest.
5. Otherwise the transition is rejected before application intake closes.

FK-003C must set `ForumKitO11yState=initialized` on the data volume before
the host first writes, and must keep Grafana and data stores private.

`o11y-runtime` root inputs owned by FK-003C: `host_user_data_base64`
(host bootstrap), `image_repository_arns`, and `retention_controller_role_arns`
on `o11y-persistent`. Cloud sets `host_state` and `cloud_mode`; the root
refuses `running` while the desired mode is `dead`.
