# Cost model by mode (dated)

Status: planning estimate for review, not an AWS quote. No resources were
provisioned and no bill was observed. Prices are USD list prices for
`eu-central-1`, before tax, without Free Tier, credits, Savings Plans, or
Reserved Instances. Sizes are the test assumptions in each environment's
`settings.tf`; they are not validated capacity. A month is 730 hours.

The near-zero idle budget is **not met** by the current `dead` mode, which
costs about USD 14.50 (Development) and 22.70 (Production) per month before
volume-dependent storage. [Cheaper idle options](#cheaper-idle-options-proposed)
compares the alternatives and recommends the smallest useful change.

## Price sources

Public AWS Price List bulk API,
`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<Offer>/current/eu-central-1/index.json`,
read on 2026-12-19:

| Offer | publicationDate |
| --- | --- |
| AmazonEC2 (instances, EBS) | 2026-12-19 |
| AmazonRDS (Aurora) | 2026-12-18 |
| AmazonCloudWatch | 2026-12-17 |
| AWSDataTransfer | 2026-12-16 |
| AmazonS3, AmazonVPC (NAT, endpoints, public IPv4) | 2026-12-14 |
| AmazonS3GlacierDeepArchive, AWSELB, awskms, AWSSecretsManager, AmazonECR, AmazonRoute53 (global) | 2026-12-10 |

Facts that are not prices come from the AWS documentation listed in
[sources](sources.md#pricing-and-billing-behaviour), also read on 2026-12-19.

## Unit prices

| Item | Unit price (USD) |
| --- | --- |
| EC2 On-Demand Linux `t4g.nano` / `micro` / `small` / `medium` / `large` | 0.0048 / 0.0096 / 0.0192 / 0.0384 / 0.0768 per hour |
| EC2 `m7g.large` | 0.0978 per hour |
| Public IPv4 address (in use or idle, including ALB and NAT addresses) | 0.005 per hour |
| NAT gateway, zonal; regional NAT gateway | 0.052 per hour (regional: per AZ in which it is configured) + 0.052 per GB |
| Interface VPC endpoint | 0.012 per endpoint-AZ-hour + 0.01 per GB |
| S3 gateway endpoint; egress-only internet gateway | no charge (data transfer still applies) |
| Application Load Balancer | 0.027 per hour + 0.008 per LCU-hour |
| Aurora Serverless v2, standard | 0.14 per ACU-hour; storage 0.119 per GB-month; I/O 0.22 per million |
| Aurora Serverless v2, I/O-Optimized | 0.19 per ACU-hour; storage 0.268 per GB-month |
| Aurora backup storage beyond the free allocation (includes manual snapshots of a deleted cluster) | 0.023 per GB-month |
| Aurora snapshot export to S3 | 0.011 per GB |
| EBS gp3 | 0.0952 per GB-month |
| EBS snapshot / snapshot archive | 0.054 / 0.0135 per GB-month; archive restore 0.0324 per GB; 90-day archive minimum |
| S3 Standard / Standard-IA / Glacier Instant Retrieval | 0.0245 / 0.0135 / 0.005 per GB-month |
| S3 Glacier Flexible Retrieval / Deep Archive | 0.00405 / 0.0018 per GB-month (90 / 180-day minimum, 40 KB metadata overhead per object) |
| S3 requests (Standard) | PUT/LIST 0.0054 per 1,000; GET 0.00043 per 1,000 |
| KMS customer managed key | 1.00 per key-month; the first and second automatic rotations each add 1.00 per month; no charge while scheduled for deletion |
| Secrets Manager | 0.40 per secret-month; no charge while marked for deletion |
| SSM Parameter Store, standard parameters | no additional charge (storage and standard throughput). SecureString decryption is a KMS request on the customer key |
| Route 53 hosted zone (private or public) | 0.50 per zone-month; private-zone queries free |
| ECR storage | 0.10 per GB-month |
| CloudWatch Logs | 0.63 per GB ingested; 0.0324 per GB-month stored |
| Data transfer out to the internet / between AZs | 0.09 per GB (first 10 TB) / 0.01 per GB in each direction |
| SQS standard; Lambda ARM; SES | 0.40 per million requests; 0.0000133334 per GB-second + 0.20 per million; 0.10 per 1,000 recipients (prices from the 2026-12-10 files) |

## Retained `dead` (current behaviour, per month)

| Item | Development | Production | Notes |
| --- | --- | --- | --- |
| KMS keys: state, application, observability | 3.00 | 3.00 | With annual rotation enabled: 6.00 in the second year and 9.00 from the third |
| Secrets Manager: 4 connection containers, 1 RDS master, ~7 out-of-band application secrets, 2 observability | 5.60 | 5.60 | 14 secrets assumed; the application count is not final |
| Route 53 private zone | 0.50 | 0.50 | |
| Aurora storage (1 GB / 10 GB assumed) | 0.12 | 1.19 | Backups within the free allocation |
| Aurora compute while paused | 0 to ~2 | 0 to ~4 | Unmeasured wake time for maintenance |
| Observability data volume (30 / 100 GB gp3) | 2.86 | 9.52 | Retained while frozen |
| Stopped observability host root volume (20 GB) | 1.90 | 1.90 | Only after the host has existed once |
| ECR images (5 / 10 GB) | 0.50 | 1.00 | |
| S3 (state, logs, job data, archives), snapshots, log storage | by volume | by volume | Cents at the assumed sizes |
| **Fixed subtotal (year 1)** | **≈ 14.50** | **≈ 22.70** | Plus Aurora wakes and volume-dependent storage |

There is no EC2 compute, NAT gateway, load balancer, interface endpoint, or
public IPv4 in `dead`. `cloud-status` lists every remaining billable resource
it can observe.

## Cheaper idle options (proposed)

None of these is implemented. Each keeps the existing guarantees unless the
row says otherwise. Deleting data stays an explicit, approved operator
action; nothing here deletes automatically.

| Option | What changes | Development | Production | Recovery trade-off |
| --- | --- | --- | --- | --- |
| Current `dead` | — | ≈ 14.50 | ≈ 22.70 | Seconds to minutes: everything is still provisioned |
| **A. Host `absent` in `dead`** after a verified freeze | `o11y-runtime` terminates the stopped instance. The data volume and S3 archive stay | −1.90 | −1.90 | The next start creates a new instance (a few minutes; user data never reformats a volume that has a filesystem). Adoption then binds the manifest to the volume only, because the instance ID changes. |
| **B. No observability storage in Development until first use** | `o11y-persistent` is planned only when an `o11y_enabled` setting is true | −6.56 (key 1.00, secrets 0.80, volume 2.86, host root 1.90) | n/a | No data exists to lose. Enabling it later is one approved plan. |
| C. Secret consolidation | Static application and connection secrets move to SSM SecureString (standard tier, application KMS key). Only the RDS-managed master secret stays in Secrets Manager | −5.20 | −5.20 | No rotation helpers for the moved values. Needs changes to the application secret workflow and the task-definition `secrets` references (outside FK-003A). Same IAM scoping and encryption. |
| D. Archive (off-season) | A manual, verified Aurora snapshot replaces the cluster. The observability data volume is removed after a verified freeze manifest and intact S3 assets. Keys, buckets, ECR, secrets and the zone stay | → ≈ 9.70 | → ≈ 10.80 | Restore takes a new cluster from the snapshot (time unmeasured; plan for tens of minutes). Connection secrets must be rewritten and the database init task re-run. Observability needs FK-003C `restore` onto a new volume. **Production only after a successful restore drill**, two approvals, and a break-glass role: the apply role cannot delete `Lifecycle=persistent` resources, and this design keeps that rule. |
| C + D | | ≈ 4.50 | ≈ 5.60 | As both |
| E. Development teardown | Every environment root is destroyed and only bootstrap remains (state bucket, state key, roles) | ≈ 1.05 (key 1.00 plus S3 cents) | **never** | Development data is gone. Rebuild is a fresh `dead`, then `slim`. Needs a typed confirmation naming the environment and account (for example `--destroy-development-data dev-<account-id>`), and it must refuse Production in code, in the role policy, and in the GitHub environment. Development never holds real participant data, so this is acceptable there only. |

Further levers that change a security property, and are therefore not
recommended without a separate decision:

- **AWS managed keys** instead of customer keys: they cost nothing, but lose key policies and `DenyWrongKey` enforcement on the state bucket.
- **A longer KMS rotation period:** caps the rotation surcharge (at most two rotations are billed), at the cost of a longer key-material lifetime.
- **Merging the application and observability keys:** saves 1.00 but widens the blast radius of one key policy.

### Recommendation

1. **Smallest useful change: A + B.** Development idles at ≈ 7.90 plus Aurora wakes (B already removes the host root volume, so A adds nothing there), and Production saves 1.90. Both are reversible, delete no data, and stay inside FK-003A's ownership. The cost is one adoption-rule change, which needs a test, and an `o11y_enabled` setting.
2. **Next: C (≈ −5.20 in both environments).** Needs the application owners to accept SSM SecureString references.
3. **Then D, and E for Development only**, as explicit operator commands with confirmation, approvals and a restore drill. Until then, `cloud-destroy` keeps doing what it does today: runtime only, never persistent data.

Even with all of these, idle cost is not zero. The state KMS key, any
remaining keys and secrets, and stored bytes keep billing.

## `slim` (per hour while running, added to `dead`)

| Item | Development | Production |
| --- | --- | --- |
| App host | 0.0384 (`t4g.medium`; Spot lower, not in the price list) | 0.0768 (`t4g.large`) |
| Host public IPv4 | 0.005 | 0.005 |
| Host root EBS 30 GB | 0.0039 | 0.0039 |
| Aurora (application pools keep at least 0.5 ACU awake) | 0.07 | 0.14 (writer and reader) |
| **Per hour** | **≈ 0.12** | **≈ 0.23** |
| **If left running a full month** | **≈ 85 + dead** | **≈ 165 + dead** |

## `live` (per hour while running, added to `dead`)

| Item | Development | Production |
| --- | --- | --- |
| App hosts, baseline 2 × `m7g.large` (cap 4 / 6) | 0.1956 (up to 0.39) | 0.1956 (up to 0.59) |
| ALB + one LCU-hour | 0.035 | 0.035 |
| ALB public IPv4 (one per AZ) | 0.01 | 0.01 |
| NAT gateway(s) + Elastic IPs | 0.057 (one) | 0.114 (one per AZ) |
| Aurora warm minimum | 0.07 (0.5 ACU) | 0.28 (1 ACU writer + reader) |
| Observability host (`t4g.medium` / `t4g.large`) | 0.0384 | 0.0768 |
| **Per hour at baseline** | **≈ 0.41** | **≈ 0.71** |
| **Eight-hour event day** | **≈ 3.30** | **≈ 5.70** |

Traffic-dependent extras: NAT processing (0.052 per GB), internet egress
(0.09 per GB), cross-AZ traffic (0.01 per GB each way), Aurora I/O
(0.22 per million), LCUs above one, Aurora peak ACUs up to the explicit
maximum (4 or 8 ACU = 0.56 or 1.12 per hour), CloudWatch Logs ingestion
(0.63 per GB), SQS, Lambda, and SES once approved.

## Egress and ingress options

Requirements that drive the choice:

- Identity must reach external OIDC issuers.
- Tasks pull from ECR and read Secrets Manager, KMS, SSM and S3.
- The database and gRPC ports must never be public.
- AWS documents that `awsvpc` tasks on EC2 container instances get no public IPv4, so private tasks need NAT, endpoints, or IPv6 egress.

Prices are per hour, added to the mode, for Development (Production in
brackets where it differs).

| Option | Egress | Ingress | Extra per hour | Isolation and operations |
| --- | --- | --- | --- | --- |
| **`slim` as implemented:** public host, bridge networking, Traefik with ACME | host public IPv4 | Traefik on the host (80/443 only) | 0.005 | All slim tasks share the host's security group, so per-service SG isolation is absent in `slim`. No NAT. |
| `slim`, private host + ALB + NAT gateway | NAT | ALB | ≈ 0.10 (+0.052 per GB) | Per-service SGs. Costs about as much as the host itself. |
| `slim`, private host + ALB + NAT instance (`t4g.nano`) | NAT instance | ALB | ≈ 0.055 | Self-managed NAT: patching, single point of failure, no AWS SLA. |
| `slim`, interface endpoints only | ≈10 endpoints × 0.012 | ALB | ≈ 0.165 | No internet at all, which breaks external OIDC and ACME. Rejected. |
| Dual-stack tasks + egress-only internet gateway | IPv6, free | ALB (IPv4 clients) | ALB only | ECR, S3, Secrets Manager, KMS, STS, Logs, SQS and SSM document dual-stack endpoints. EC2 Messages has none. IPv6 reachability of the external OIDC issuers is unverified. Promising; needs a spike. |
| **`live` as implemented:** private `awsvpc` tasks, ALB, NAT only while `live` | NAT, one per AZ in Production | ALB | 0.057 (0.114) | Per-service SGs and private placement. The NAT is destroyed when leaving `live`. |
| `live`, regional NAT gateway | regional NAT | ALB | 0.052 per configured AZ + EIP | Same price per AZ. Simpler routing, but it can take up to 60 minutes to expand into a new AZ. No saving. |
| `live`, public bridge hosts behind ALB (no NAT) | host IPv4 | ALB | 0.005 per host | Saves 0.05 (0.10) per hour but gives up per-service SGs and private subnets for Identity and Core. Rejected for Production. |
| `live`, interface endpoints instead of NAT | ≈10 × 2 AZ × 0.012 | ALB | ≈ 0.24 | More expensive than NAT and still breaks OIDC. Rejected. |

**Why NAT in `live` is an accepted deviation.** The budget forbids a
*permanent* NAT, and there is none. The NAT gateway lives in the
`app-runtime` root and exists only while the desired mode is `live`; `slim`
and `dead` plan it away, and `cloud-status` reports any that remain. It costs
about 0.46 (Development) or 0.91 (Production) per eight-hour event day, plus
0.052 per GB. That buys private placement and per-service security groups,
which keep Identity and Core reachable only on their named ports, as the
privacy boundaries require. Production may use `nat_single_az` to save
0.057 per hour if losing egress during an AZ outage is acceptable. That
setting is a reviewed change in `settings.tf`.

**Observability in `slim`.** The host is private. Without NAT it needs six
interface endpoints in one AZ (`ssm`, `ssmmessages`, `ec2messages`,
`ecr.api`, `ecr.dkr`, `secretsmanager`), which is 6 × 0.012 = 0.072 per hour,
more than a `t4g.medium` host. `o11y_in_slim` stays false by default.
Running observability with `live`, which has NAT, or deciding on a NAT
instance, are the cheaper choices.

## Uncertainties

- Spot prices, Aurora wake frequency and idle ACU, and whether pools close connections are unmeasured.
- The number of application secrets is not final.
- ALB LCUs, NAT bytes, cross-AZ bytes, and log volume depend on event traffic.
- Observability S3 volume depends on FK-003C retention and manifests.
- Aurora snapshot restore time and the free-backup-allocation behaviour after cluster deletion come from documentation, not a measurement. AWS states that manual snapshots of a deleted cluster are billed at their full size.
- Support plan, tax, and currency conversion are excluded.

Before any approval, recompute with the AWS Pricing Calculator using measured
inputs, and set AWS Budgets alerts before the first `apply`.
