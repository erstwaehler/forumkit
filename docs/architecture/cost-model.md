# Cost model and operating profiles

Status: planning model, not an AWS quote. Prices vary by region, usage, retention, support plan and current service pricing. Recalculate from current AWS pricing before approval; this document makes no Free Tier or credit assumption.

## Cost drivers

| Profile | Likely recurring or usage-driven items | Cost controls |
| --- | --- | --- |
| Dormant | S3 backup/artifact storage and requests, ECR/GHCR storage, KMS keys/requests, Route 53 hosted zones/domain registration, CloudWatch log retention and custom metrics, SQS stored messages, Aurora storage/backups, support plan | Stop compute and remove ALB/NAT; set log/backup retention and artifact lifecycle; periodically review keys, snapshots and public IPv4 allocations. Aurora pause may not eliminate storage, backup, or all monitoring charges. |
| Development | Temporary EC2/ECS capacity, Aurora compute/storage, endpoint hourly/data charges, logs/metrics, artifact pulls, external egress and optional ALB/NAT | Create on demand, synthetic data, cap task counts and database capacity, use private VPC endpoints when economical, scheduled teardown, short log retention. |
| Event | On-Demand baseline EC2, optional Spot overflow, Aurora active capacity and I/O, ALB if selected, SQS/Lambda invocations, SES sends, logs/metrics/traces, backup storage and egress | Load test only in authorized environment, set scaling ceilings and queue alarms, rehearse rollback, precompute budget ranges and alert thresholds, remove temporary networking after event. |

The principal dormant risk is confusing stopped compute with zero bill. Retained storage, backups, logs, registries, KMS keys, DNS, support and networking endpoints may continue to incur charges. A NAT Gateway and ALB have fixed hourly cost while provisioned; neither is a default Dormant resource. VPC endpoints can also have ongoing hourly/data charges, so endpoint selection should be costed against a temporary egress path rather than assumed free.

## Required estimate inputs

Before a budget is approved, record service counts and hours per profile, EC2 family and architecture, Aurora engine/version and capacity/IOPS, database storage and backup retention, queue/job volume, log/metric/trace ingestion and retention, artifact sizes, egress volume, endpoint set, ALB/NAT duration, SES volume, and tax/currency treatment. Include a conservative event-day peak and recovery window, not only average attendance.

Use AWS Pricing Calculator and current service pricing for a dated estimate. Set budget alarms before provisioning. Verify account-specific credits in the AWS billing console; do not model unverified credits as available funding.
