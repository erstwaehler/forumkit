# Cost model and operating modes

Status: planning model, not an AWS quote. The dated per-mode prices are in [`infrastructure/opentofu/docs/cost-model.md`](../../infrastructure/opentofu/docs/cost-model.md); the first test's bounds are in [first AWS Development test](../operations/aws-dev-first-test.md). The complete state and transition design is in [FK-003](fk-003.md). Prices vary by Frankfurt usage, retention, traffic, endpoint selection, support plan, and tax. Do not model unverified credits or Free Tier eligibility.

## Cost by mode

| Mode | Main cost drivers | Controls |
| --- | --- | --- |
| `dead` | Aurora storage and backups, and possibly non-zero compute; S3 archives and requests; ECR; KMS; SQS messages; DNS; state versions and audit logs; observability EBS volumes and snapshots | No application or observability EC2, ALB, NAT, public IPv4, or paid runtime endpoints. Pause Aurora at zero ACUs only after engine/version and connection checks. Status must name every retained resource that can still incur charges. |
| `slim` | One EC2 host, Aurora compute while active, public IPv4, storage, and external egress | Development Spot where interruption is acceptable; production On-Demand; Traefik instead of ALB; no NAT; finite service counts; pause Aurora after idle where eligible. |
| `live` | Multi-AZ On-Demand baseline and bounded scaling, ALB hours/LCUs, Aurora peak capacity, SQS/Lambda work, cross-AZ traffic, observability, backups, and required egress | Pre-scale only for an approved event window; cap ASG, ECS, queue, and Aurora capacity; use Spot only for retryable overflow; alarm on budgets and service capacity; remove runtime after the event. |

The OpenTofu state backend, Aurora data, backups, KMS keys, queues, and archives are persistent costs. `cloud-destroy` removes application runtime only. Freezing observability stops its EC2 host but retains encrypted EBS volumes and S3 archives. A frozen production account can still have a bill.

## Networking cost comparison

| Network path | Recurring cost shape | Fit |
| --- | --- | --- |
| Public slim host with restrictive security group | EC2 and public IPv4 while active; no NAT Gateway | Low-cost slim profile. Inbound allows only Traefik web ports and approved administration. Internal service and database ports have no public ingress rule. |
| Private tasks plus VPC endpoints | S3 gateway endpoint has no hourly endpoint charge; interface endpoints incur per-AZ hourly and data processing charges | Preferred for AWS service APIs when the selected endpoint set is cheaper than an egress path. Delete paid interface endpoints in `dead`. |
| Private tasks plus NAT Gateway | NAT hourly charge and per-GB processing charge, even at low traffic | Use only for an approved time-bounded event when external OIDC/API traffic requires general Internet egress. Never leave it as an idle default. |
| NAT instance or egress proxy | Compute cost plus patching, monitoring, failover, and abuse-control ownership | Lower direct price may transfer cost to operations. Do not adopt for production without a named operator and tested recovery. |

S3/DynamoDB gateway endpoints, interface endpoint charges, and NAT behavior are summarized with first-party links in [FK-003 source notes](fk-003-source-notes.md). No endpoint is free by assumption; compare actual hourly and traffic cost against the approved workload.

## Estimate inputs

Before a budget is approved, record service counts and hours per mode, EC2 family and architecture, Aurora engine/version/ACUs/storage/I/O/backups, queue and Lambda volume, SES volume, S3 and ECR size/request rates, logs/metrics/traces retention and ingestion, interface endpoint set, cross-AZ transfer, ALB hours/LCUs, egress, and recovery window. Use a dated AWS Pricing Calculator estimate and set budget alerts before any provisioning.
