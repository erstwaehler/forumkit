# Proposed AWS target

Status: Proposed design only. No account, infrastructure, provider configuration, state backend or AWS resource is created by this repository foundation.

## Target shape

- Region: `eu-central-1`; separate Development and Production member accounts.
- Classic Amazon ECS using EC2 Auto Scaling Groups and ECS capacity providers, with ARM64 Graviton instances. Spot is for interruptible, non-critical work; event operations retain an On-Demand baseline and capacity headroom.
- Aurora Serverless PostgreSQL is the relational target. Confirm engine/version and region support for auto-pause to zero before relying on scale-to-zero; configure maximum capacity, timeout and wake-up expectations for event traffic.
- Lambda is the preferred execution adapter for bounded Solver and Mailer jobs. ECS RunTask remains an optional Solver path if benchmarks or job duration require it.
- SQS queues with dead-letter queues isolate retryable Solver and Mailer work. SES is a future delivery provider.
- S3 stores encrypted backups and explicitly controlled artifacts. IAM roles, KMS encryption, and ECR and/or GHCR provide workload and artifact boundaries.
- Traefik remains useful for development and self-hosted installs. A public ALB is optional for production event operations, not a dormant default.

## Network proposal

Use private subnets for ECS tasks and PostgreSQL. Do not assign public IPs to database instances. Security groups should allow only: ingress to the selected web ingress; ingress from the BFF/task security group to Core gRPC; Identity access from the BFF and approved callback paths; database access from the owning service task only; and egress to named AWS endpoints or approved external identity/email hosts. No broad `0.0.0.0/0` database or service ingress.

For AWS service access without a permanent NAT Gateway, use VPC endpoints where supported: S3 gateway endpoint, ECR API and Docker endpoints, CloudWatch Logs, SSM, KMS and other required AWS APIs. Put services in private subnets and use narrowly scoped endpoint policies. Calls to external OIDC providers or public APIs need controlled egress. During a time-bounded Development/Event profile, choose either a temporary NAT Gateway with an explicit deletion schedule or a reviewed egress proxy/NAT instance; the higher availability requirement for event traffic and its cost must be decided before implementation. A zero-egress profile cannot reach external OIDC issuers or SES public endpoints.

Service discovery should use ECS Service Connect or Cloud Map within the VPC, with mTLS still required at the application boundary. Do not expose native gRPC to the public internet. If an ALB is selected, terminate public HTTPS there and use separately authenticated/encrypted internal service calls. The exact ingress topology is unresolved.

## Operational profiles

1. **Dormant:** desired ECS count zero, no ALB, no public IPs, no NAT Gateway, and no active development services. Retain only explicitly approved data, encryption keys, queues and artifacts. Confirm how Aurora pauses and how restoration/readiness behaves before describing this profile as zero-cost.
2. **Development:** short-lived infrastructure with synthetic data, least-privilege developer roles, private DB, bounded log retention, and teardown automation. No production participant data.
3. **Event:** pre-scaled On-Demand baseline, capacity-provider scaling with optional Spot for replaceable tasks, tested database capacity, monitored queue depth and delivery, tested backup restoration, and a documented incident/rollback plan. No production provisioning until organizational approval.

## IAM and deployment

Use GitHub Actions OIDC federation to assume narrowly scoped roles, split by account and environment. CI validation jobs get read-only repository permissions and no cloud credentials. A separate protected deployment workflow, human approval, immutable artifact digest and environment-specific trust policy are future work. Never store long-lived AWS credentials in GitHub secrets or repository files.

## Pending questions

- Concrete production ingress topology (public ALB, CDN, or other reviewed edge).
- Final EC2 instance families, counts, capacity-provider weights, and event scaling bounds.
- Whether Solver uses Lambda, ECS RunTask, or both after representative benchmarks.
- ECR, GHCR, or a documented split registry strategy.
- Production metrics/logs/traces hosting (CloudWatch, Loki/Tempo, or managed service).
- Availability and maintenance responsibilities for school-specific OIDC providers.
- Formal privacy controller/processor and school/event responsibilities.
- Verified AWS credit eligibility; no Free Tier or credit assumptions are included.

## References

- [ECS capacity providers](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/asg-capacity-providers.html)
- [Aurora Serverless v2 auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)
- [AWS VPC endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints.html)
- [GitHub Actions OIDC in AWS](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-idp_oidc.html)
