# Shared interfaces (FK-003A ↔ FK-003C ↔ integration)

Status: implemented by FK-003A. The lock, mode, observability command,
manifest and host-parameter interfaces shared with FK-003C are specified in
[lifecycle contract v1](lifecycle-contract.md) (proposed; FK-003C has not
adopted it yet).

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
| `o11y-persistent` | `kms-key-arn`, `loki-bucket(-arn)`, `tempo-bucket(-arn)`, `backups-bucket(-arn)`, `data-volume-id`, `availability-zone`, `secret-ingest-arn`, `secret-host-arn` |
| `o11y` (host-facing, snake_case) | see [lifecycle contract](lifecycle-contract.md#ssm-parameters) |
| `o11y-runtime` | `collector-sg-id`, `collector-dns-name`, `collector-otlp-http-endpoint`, `host-role-arn`, `instance-id` (when a host exists) |

Lists are comma-joined. Secret ARNs are references only; values never appear.

## Tags

Every resource gets `Project=forumkit`, `Environment=dev|prod`,
`ManagedBy=opentofu`, and `Lifecycle=bootstrap|persistent|runtime` through
provider default tags. Instances and volumes launched by Auto Scaling get the
same tags through the launch template. No tag holds event, school, or
participant data.

## Lock, desired mode, and observability commands

Specified in [lifecycle contract v1](lifecycle-contract.md): command flags,
the result envelope, exit codes, fencing rules, nested freeze, retries,
manifest checks, and host permissions.

FK-003A's `dead` decision rules (`scripts/cloud/src/o11y.ts`):

1. An in-progress freeze is resumed with the Cloud owner handle.
2. A running host is frozen (nested) before capacity is removed.
3. A stopped host is adopted only when a complete, verified manifest matches its instance and volume IDs and no start or reattachment happened since.
4. No-data skip: Development with a stopped or absent host, or any environment with no host at all, and `ForumKitO11yState=empty` on the data volume, no Loki/Tempo object versions, and no manifest.
5. Otherwise the transition is rejected before application intake closes.

`o11y-runtime` root inputs owned by FK-003C: `host_user_data_base64`
(host bootstrap), `image_repository_arns`, and `retention_controller_role_arns`
on `o11y-persistent`. Cloud sets `host_state` and `cloud_mode`; the root
refuses `running` while the desired mode is `dead`.
