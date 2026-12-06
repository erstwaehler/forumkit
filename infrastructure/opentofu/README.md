# OpenTofu architecture proposal

Status: design only. There are no provider blocks, state backends, credentials, plans, resource modules, or apply workflows in this milestone.

The FK-003 design uses shared modules and independent account-specific roots in Frankfurt. Development and Production have separate state backends and roles. State and resource lifecycle are split into bootstrap, application persistent, application runtime, observability persistent, and observability runtime boundaries. Each environment supports `dead`, `slim`, and `live` modes. Production writes require protected approval and a production-specific short-lived role.

Proposed shared modules:

- `modules/network`: VPC/subnet identity, routing, security groups, and selected private endpoints.
- `modules/ecs-capacity`: ECS cluster, Graviton EC2 Auto Scaling groups, and classic ECS capacity providers.
- `modules/application`: task definitions, services, task roles, Service Connect, Traefik or ALB target integration.
- `modules/database`: private Aurora PostgreSQL, capacity bounds, service-owned database policy, and backup settings.
- `modules/jobs`: SQS/DLQs, Solver and Mailer Lambda execution roles/functions, and SES permissions.
- `modules/artifacts`: ECR, encrypted S3 application data, KMS policy, and object lifecycle.
- `modules/o11y-runtime`: Collector, Grafana, Prometheus, Loki, Tempo, Alertmanager, EC2, and runtime security groups.
- `modules/o11y-storage`: encrypted S3 archives, manifests, EBS data volumes/snapshots, KMS access, and retention.

All undecided resource details remain proposed. Do not apply a plan until an implementation milestone adds reviewed state/recovery, identity, network, privacy, cost, and teardown checks. Production data, backups, keys, and state are never removed by a mode transition.

See the [FK-003 state layout and transition design](../../docs/architecture/fk-003.md), the [AWS architecture](../../docs/architecture/aws-target.md), and the [cost model](../../docs/architecture/cost-model.md). No AWS resources were provisioned for this coordination task.
