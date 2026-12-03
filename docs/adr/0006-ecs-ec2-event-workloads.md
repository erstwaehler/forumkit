# ADR 0006: ECS on EC2 and event-driven AWS jobs

- Status: Proposed
- Date: 2026-12-02

## Context

The target needs cost-controlled idle operation and predictable event-day capacity. Workloads are small service processes and bounded background jobs; Kubernetes is excluded.

## Proposal

Use classic ECS with EC2 Auto Scaling Groups and capacity providers on Graviton ARM64. Maintain an On-Demand event baseline and consider Spot only for interruptible work. Use Lambda for bounded Solver/Mailer jobs, SQS with DLQs, Aurora Serverless PostgreSQL, SES and S3. Use private service discovery and VPC endpoints; expose only an approved web ingress.

## Consequences

The target avoids EKS and can scale compute down between event profiles. Job suitability, instance sizing, ingress, egress, registry and monitoring choices still need workload measurements and explicit review. No resources are provisioned by this ADR.
