# Sources and assumptions (FK-003A)

Checked 2026-12-17/18. These references support design choices; they do not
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
