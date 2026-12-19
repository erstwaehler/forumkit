# Sources and assumptions (FK-003A)

Checked 2026-12-17/18 (pricing and billing behaviour 2026-12-19). These references support design choices; they do not
prove anything was deployed.

## Sources

| Topic | Source | Used for |
| --- | --- | --- |
| Aurora auto-pause | [Aurora Serverless v2 auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) | 0 ACU minimum needs Aurora PostgreSQL 16.3+, 15.7+, 14.12+, or 13.15+; 300-86,400 s pause delay; any user connection, RDS Proxy, logical replication, global database, or zero-ETL keeps the writer awake; readers in tiers 0-1 pause with the writer; maintenance wakes for at least 20 minutes; RDS health probes do not count |
| OpenTofu S3 backend | [S3 backend](https://opentofu.org/docs/language/settings/backends/s3/), [1.10 release notes](https://opentofu.org/docs/v1.10/intro/whats-new/) | `use_lockfile = true` native locking without DynamoDB; versioning recommended |
| OpenTofu testing | `tofu test` with `mock_provider`, `override_data`, `expect_failures` (OpenTofu 1.11.5 CLI) | Offline plans without credentials |
| S3 conditional writes | [Conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html); AWS CLI 2.43.2 `put-object --if-match/--if-none-match` | Lock, control, journal, and approval writes |
| ECS on EC2 | [Capacity providers](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/asg-capacity-providers.html), [ARM64 tasks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm-specifying.html) | Managed scaling, managed draining, termination protection, `ARM64` runtime platform |
| awsvpc on EC2 | ECS task networking documentation (task ENIs do not receive public IPs on the EC2 launch type) | Bridge mode in `slim`, private `awsvpc` plus NAT in `live` |
| VPC endpoints and NAT | [Gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html), [NAT pricing](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-pricing.html) | Free S3 gateway; endpoint-versus-NAT comparison |
| Prices | AWS Price List files, see [cost model](cost-model.md) | Dated per-mode estimates |
| Provider | Registry `hashicorp/aws` 6.75.0 (latest on 2026-12-17) | Pinned exactly in roots; `>= 6.75.0, < 7.0.0` in modules |

## Assumptions

- OpenTofu `>= 1.10.0, < 1.12.0`; validated with 1.11.5.
- AWS provider 6.x: `aws_region.region`, `aws_vpc_security_group_*_rule`, `seconds_until_auto_pause`, and `aws_ec2_instance_state` are available in 6.75.0 (validated by `tofu validate`).
- Aurora PostgreSQL `17.7` exists and is Serverless v2 eligible in `eu-central-1`. This is not verified against the API; the controller checks `DescribeDBEngineVersions` before writes and reports when 0 ACU is unavailable.
- The ECS-optimized AL2023 ARM64 AMI SSM parameter and the AL2023 ARM64 parameter exist in `eu-central-1` (standard public parameters).
- IAM condition keys used: `ecs:cluster` for ListTasks/DescribeTasks/DescribeContainerInstances, `aws:ResourceTag/Lifecycle` for destructive actions on taggable resources, `aws:RequestedRegion`. Where a key was not verified (for example disabling RDS deletion protection), the plan policy check enforces the rule instead of IAM.
- Instance sizes, ACU bounds, task sizes, and scale caps are test assumptions, not measured capacity.
- IAM condition keys added for the observability host (lifecycle contract v1): `kms:ResourceAliases` and `kms:EncryptionContext:aws:s3:arn` (bucket ARN, because the state bucket uses an S3 Bucket Key), `aws:TagKeys` and `aws:RequestTag/ForumKitO11yState` on `ec2:CreateTags`. They come from documentation and have not been exercised against IAM.

## Pricing and billing behaviour

Read 2026-12-19. Price values and offer publication dates are in the [cost model](cost-model.md#price-sources).

| Fact | Source |
| --- | --- |
| No charge for KMS keys scheduled for deletion; the first and second rotations each add USD 1 per month | [AWS KMS pricing](https://aws.amazon.com/kms/pricing/) |
| No charge for secrets marked for deletion | [Delete a Secrets Manager secret](https://docs.aws.amazon.com/secretsmanager/latest/userguide/manage_delete-secret.html) |
| Parameter Store standard parameters and standard throughput have no additional charge | [Systems Manager pricing](https://aws.amazon.com/systems-manager/pricing/) |
| Manual snapshots of a deleted Aurora cluster remain and are billed at full size; automated backups are deleted with the cluster unless retained, and retained ones are billed after one day | [Aurora storage and backup](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-storage-backup.html), [Retaining automated backups](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.Retaining.html) |
| S3 minimum storage durations and per-object archive metadata overhead | [S3 storage classes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html) |
| EBS snapshot archive 90-day minimum | [Snapshot archive pricing](https://docs.aws.amazon.com/ebs/latest/userguide/snapshot-archive-pricing.html) |
| Regional NAT gateway: billed per hour in each configured AZ; can take up to 60 minutes to expand | [Regional NAT gateways](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html), [VPC pricing](https://aws.amazon.com/vpc/pricing/) |
| Egress-only internet gateway has no hourly charge | [Egress-only internet gateway](https://docs.aws.amazon.com/vpc/latest/userguide/egress-only-internet-gateway.html) |
| `awsvpc` tasks on EC2 get no public IPv4; dual-stack tasks can use an egress-only internet gateway | [awsvpc task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-networking-awsvpc.html) |
| Dual-stack endpoints for ECR, S3, SSM, Secrets Manager, KMS, STS, Logs, SQS; none documented for SSM Messages or EC2 Messages | [AWS services that support IPv6](https://docs.aws.amazon.com/vpc/latest/userguide/aws-ipv6-support.html), [ECR requests](https://docs.aws.amazon.com/AmazonECR/latest/userguide/ecr-requests.html) |
