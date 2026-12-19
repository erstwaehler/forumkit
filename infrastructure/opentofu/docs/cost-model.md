# Cost model by mode (dated)

Status: planning estimate for review, not an AWS quote. No resources were
provisioned and no bill was observed. Prices are USD list prices for
`eu-central-1`, before tax, without Free Tier, credits, Savings Plans, or
Reserved Instances. Sizes are the test assumptions in each environment's
`settings.tf`; they are not validated capacity.

## Price sources

Read from the public AWS Price List (`pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<service>/current/eu-central-1/index.json`)
and the EC2/EBS metered unit maps on 2026-12-18. Publication dates of the files used:

| Offer | Published |
| --- | --- |
| EC2 instances, EBS, NAT gateway | 2026-12-17 |
| RDS (Aurora) | 2026-12-17 |
| CloudWatch | 2026-12-17 |
| Data transfer | 2026-12-16 |
| S3, VPC (endpoints, public IPv4) | 2026-12-14 |
| ELB, ECR, KMS, Lambda, SQS, Secrets Manager | 2026-12-10 |
| Route 53 (global) | 2026-12-10 |
| SES | 2026-11-04 |

| Item | Unit price |
| --- | --- |
| EC2 `t4g.medium` / `t4g.large` / `m7g.large` On-Demand (Linux) | 0.0384 / 0.0768 / 0.0978 per hour |
| Public IPv4 address (in use or idle, including ALB and NAT addresses) | 0.005 per hour |
| NAT gateway | 0.052 per hour + 0.052 per GB processed |
| Application Load Balancer | 0.027 per hour + 0.008 per LCU-hour |
| Interface VPC endpoint | 0.012 per endpoint-AZ-hour + 0.01 per GB |
| S3 gateway endpoint | no charge |
| Aurora Serverless v2 (standard storage) | 0.14 per ACU-hour; storage 0.119 per GB-month; I/O 0.22 per million |
| Aurora Serverless v2 (I/O-Optimized) | 0.19 per ACU-hour; storage 0.268 per GB-month; no I/O charge |
| Aurora backup storage beyond the free allocation | 0.023 per GB-month |
| EBS gp3 | 0.0952 per GB-month; EBS snapshots 0.054 per GB-month |
| S3 Standard | 0.0245 per GB-month (first 50 TB); PUT/LIST 0.0054 per 1,000; GET 0.0043 per 10,000 |
| KMS customer managed key | 1.00 per key-month; 0.03 per 10,000 requests |
| Secrets Manager | 0.40 per secret-month; 0.05 per 10,000 API calls |
| ECR storage | 0.10 per GB-month |
| SQS standard | 0.40 per million requests (first tier) |
| Lambda ARM | 0.0000133334 per GB-second; 0.20 per million requests |
| CloudWatch Logs | 0.63 per GB ingested; 0.0324 per GB-month stored |
| SES | 0.10 per 1,000 recipients |
| Data transfer out to the internet | 0.09 per GB (first 10 TB, Free Tier not assumed) |
| Cross-AZ / Elastic IP / ELB regional transfer | 0.01 per GB in each direction |
| Route 53 private hosted zone | 0.50 per zone-month |

A month below is 730 hours.

## Mode estimates

### `dead` (residual, per month)

| Item | Development | Production | Notes |
| --- | --- | --- | --- |
| KMS keys (state, application, observability) | 3.00 | 3.00 | Requests add cents |
| Secrets Manager (4 connection containers, RDS master, ~7 out-of-band TLS/auth secrets) | 4.80 | 4.80 | Count depends on the secret workflow |
| Route 53 private zone | 0.50 | 0.50 | |
| Aurora compute | ~0 to 2 | ~0 to 4 | Paused at 0 ACU only with no client connection. Maintenance wakes keep it running at least 20 minutes each time. Production has a reader (promotion tier 1) that pauses with the writer |
| Aurora storage (assumed 1 GB dev / 10 GB prod) | 0.12 | 1.19 | Backups within the free allocation |
| Observability data volume (30 GB / 100 GB gp3) | 2.86 | 9.52 | Retained while frozen |
| Stopped observability host root volume (20 GB) | 1.90 | 1.90 | Only after the host has existed once |
| ECR images (assumed 5 GB / 10 GB) | 0.50 | 1.00 | Lifecycle keeps 30 tagged images per repository |
| S3 state, access logs, job data, archives | volume | volume | Loki/Tempo versions referenced by backup manifests stay billable for up to 93 days |
| EBS and Aurora snapshots | volume | volume | |
| CloudWatch Logs storage | volume | volume | Retention 7 days dev / 30 days prod |
| **Fixed subtotal** | **about 14 to 16** | **about 22 to 26** | Plus volume-dependent storage. Never zero. |

There is no EC2 compute, NAT gateway, load balancer, interface endpoint, or
application public IPv4 in `dead`. `cloud-status` lists every remaining
billable resource it can observe.

### `slim` (per hour while running, added to `dead`)

| Item | Development | Production |
| --- | --- | --- |
| App host | 0.0384 (`t4g.medium`, Spot would be lower) | 0.0768 (`t4g.large`) |
| Host public IPv4 | 0.005 | 0.005 |
| Host root EBS 30 GB | 0.0039 | 0.0039 |
| Aurora (application pools keep at least 0.5 ACU awake) | 0.07 | 0.14 (writer and reader) |
| **Per hour** | **about 0.12** | **about 0.23** |
| **If left running a full month** | **about 85 + dead** | **about 165 + dead** |

Aurora usually dominates. Application connection pools that never close
prevent auto-pause; see [network and data access](network.md#aurora-auto-pause).
Optional observability in `slim` adds the host (0.0384 or 0.0768 per hour)
and, without NAT, five interface endpoints in one AZ (5 × 0.012 = 0.06 per
hour), which costs more than a small host. Prefer running observability with
`live`, or accept that cost explicitly.

### `live` (per hour while running, added to `dead`)

| Item | Development | Production |
| --- | --- | --- |
| App hosts, baseline 2 × `m7g.large` (cap 4 / 6) | 0.1956 (up to 0.39) | 0.1956 (up to 0.59) |
| ALB + one LCU-hour | 0.035 | 0.035 |
| ALB public IPv4 (one per AZ) | 0.01 | 0.01 |
| NAT gateway(s) | 0.052 (one) | 0.104 (one per AZ) |
| NAT Elastic IPs | 0.005 | 0.01 |
| Aurora warm minimum | 0.07 (0.5 ACU) | 0.28 (1 ACU writer + reader) |
| Observability host (`t4g.medium` / `t4g.large`) | 0.0384 | 0.0768 |
| **Per hour at baseline** | **about 0.41** | **about 0.71** |
| **Eight-hour event day** | **about 3.30** | **about 5.70** |

Traffic-dependent extras: NAT processing (0.052 per GB), internet egress
(0.09 per GB), cross-AZ traffic (0.01 per GB each way, for example ALB to
tasks and tasks to Aurora in the other AZ), Aurora I/O (0.22 per million),
LCUs above one, Aurora peak ACUs up to the explicit maximum (4 or 8 ACU =
0.56 or 1.12 per hour), CloudWatch Logs ingestion (0.63 per GB), SQS
(0.40 per million requests), Lambda (ARM GB-seconds) once workers exist, and
SES (0.10 per 1,000 recipients) once approved.

## Uncertainties

- Spot prices for Development `slim` are not in the price list used here; the On-Demand price is the upper bound.
- Aurora wake frequency for maintenance, actual ACU at idle, and whether pools close connections are unmeasured.
- ALB LCU consumption, NAT bytes, cross-AZ bytes, and log volume depend on event traffic.
- The number of out-of-band secrets depends on the secret provisioning workflow, which is not part of this milestone.
- Observability S3 volume depends on FK-003C retention and backup manifests.
- Support plan, tax, and currency conversion are excluded.

Before any approval, recompute with the AWS Pricing Calculator using measured
event inputs, and set AWS Budgets alerts before the first `apply`.
