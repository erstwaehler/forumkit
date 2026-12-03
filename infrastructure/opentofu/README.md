# OpenTofu architecture proposal

Status: design only. There are no provider blocks, remote-state settings, cloud credentials, plans, resources or apply workflows in this milestone.

## Proposed module boundaries

- `modules/network`: VPC, private/public subnets, route tables, VPC endpoints and narrowly scoped security groups.
- `modules/ecs-cluster`: EC2 Auto Scaling Groups, Graviton launch templates, capacity providers and ECS cluster/Service Connect.
- `modules/application`: task definitions and services for web, Identity and Core, with secrets injected from an approved secret store.
- `modules/data`: Aurora PostgreSQL, isolated databases/roles, backup policy and private access.
- `modules/jobs`: SQS queues/DLQs, Solver and Mailer Lambda execution roles/functions, and SES permissions.
- `modules/observability`: selected logs, metrics, traces, alarms and retention only after hosting is decided.
- `modules/artifacts`: ECR and/or S3 lifecycle, encryption and access policy after registry strategy is decided.

Each environment should compose only the modules it needs. Keep `environments/development` and `environments/production` separate, with distinct member accounts, state keys, role trust, variables, and approval boundaries. The production environment must not be selectable from a developer's local identity by default. Any future state backend must be encrypted, versioned, access logged, locked and documented before Terraform code is added.

No module should make PostgreSQL public, create unrestricted security groups, assume AWS credits or Free Tier eligibility, create EKS, commit long-lived credentials, or leave development compute running by default. Development and Event profiles must have explicit teardown and cost ownership. Production resources require organizational approval in a later milestone.

See [AWS target](../../docs/architecture/aws-target.md) and [cost model](../../docs/architecture/cost-model.md). All module boundaries and accounts are proposed, not accepted or provisioned.
