# ADR 0006: ECS on EC2 and event-driven AWS jobs

- Status: Proposed
- Date: 2026-12-02

## Context

The target needs cost-controlled idle operation and predictable event-day capacity. Workloads are small service processes and bounded background jobs. Kubernetes and long-term compute commitments are outside the target.

## Proposal

Use classic ECS EC2 capacity providers backed by Auto Scaling groups on Graviton ARM64. Development may use Spot for interruption-tolerant tasks. Production `slim` and `live` modes use an On-Demand baseline. `slim` uses one application host and Traefik ingress; `live` uses a pre-scaled baseline in at least two AZs, bounded Auto Scaling, and a public ALB.

Use SQS queues with dead-letter queues for asynchronous work, Lambda for bounded Solver and Mailer jobs, Aurora Serverless PostgreSQL for Core and Identity, S3 for artifacts/backups, SES for approved mail delivery, IAM roles, KMS, and ECR as the proposed default registry. Keep each workload's data access within its service boundary. Use VPC endpoints where their costs fit, and do not leave a NAT Gateway running while the environment is idle.

## Consequences

Compute can stop between events while persistent databases, keys, queues, backups, and state remain. Spot interruptions require idempotent jobs and retry handling. Development `live` still needs a finite capacity and cost bound. Job runtime and duration, instance family, ALB target network mode, egress, database capacity, SES authorization, and ECR lifecycle remain open. No resources are provisioned by this ADR.

See [AWS target](../architecture/aws-target.md) and task FK-003A in [FK-003](../architecture/fk-003.md).
