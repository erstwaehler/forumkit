# Proposed AWS target

Status: Proposed design only. No AWS account or resource exists. OpenTofu modules, roots and the lifecycle controller exist in [`infrastructure/opentofu`](../../infrastructure/opentofu/README.md) and are tested offline only (see [FK-003D integration](fk-003d-integration.md)); nothing has been applied. The lifecycle, state, network, cost, command, and implementation details are in [FK-003](fk-003.md).

## Environment isolation

Development and Production are separate AWS accounts in `eu-central-1`. They use the same reviewed OpenTofu modules, with separate roles, state buckets, encryption keys, VPCs, data, and approval paths.

```mermaid
flowchart LR
  Repo[ForumKit repository\nshared pinned OpenTofu modules]
  Repo --> DevRoot[Development roots and state]
  Repo --> ProdRoot[Production roots and state]
  DevRoot --> DevAcct[Development AWS account\neu-central-1]
  ProdRoot --> ProdAcct[Production AWS account\neu-central-1]
  DevAcct -. separate account, role, keys, data .- ProdAcct
```

## Application and observability architecture

```mermaid
flowchart LR
  Users[Event users]

  subgraph EnvVPC[Environment VPC, eu-central-1]
    SlimEntry[Traefik\nslim mode only]
    LiveEntry[Public ALB\nlive mode only]
    subgraph AppAZ1[Application AZ 1]
      ECS1[ECS EC2 Capacity Provider\nGraviton ARM64]
      Web
      Core[Core gRPC]
      Identity[Identity HTTPS]
      ECS1 --- Web
      ECS1 --- Core
      ECS1 --- Identity
    end
    subgraph AppAZ2[Application AZ 2, live mode]
      ECS2[ECS EC2 Capacity Provider\nbounded scaling]
    end
    subgraph O11yAZ[Observability AZ, distinct from primary app host]
      O11yHost[Dedicated EC2 observability host]
      OTel[OpenTelemetry Collector\nprivate receiver]
      Prom[Prometheus]
      Loki[Loki]
      Tempo[Tempo]
      Grafana[Grafana\nprivate administration]
      Alertmanager[Alertmanager]
      O11yHost --- OTel
      OTel --> Prom
      OTel --> Loki
      OTel --> Tempo
      Prom --> Alertmanager
      Grafana --> Prom
      Grafana --> Loki
      Grafana --> Tempo
    end
    Aurora[(Aurora Serverless PostgreSQL\nprivate cluster)]
    CoreDB[(Core database)]
    IdentityDB[(Identity database)]
    Aurora --- CoreDB
    Aurora --- IdentityDB
    Core --> CoreDB
    Identity --> IdentityDB
    Endpoints[Selected private VPC endpoints]
    Web --> Core
    Web --> Identity
    Web -->|safe telemetry only| OTel
    Core -->|safe telemetry only| OTel
    Identity -->|safe telemetry only| OTel
  end

  Users --> SlimEntry
  Users --> LiveEntry
  subgraph Managed[Regional AWS services]
    SolverQueue[SQS Solver queue + DLQ]
    MailQueue[SQS Mailer queue + DLQ]
    Solver[Solver Lambda\npseudonymized input]
    Mailer[Mailer Lambda\nno database access]
    SES[SES]
    Artifacts[(S3 application data and backups)]
    LokiArchive[(Encrypted Loki S3 archive)]
    TempoArchive[(Encrypted Tempo S3 archive)]
    BackupArchive[(Versioned backup S3 archive)]
    ECR[ECR images by digest]
    KMS[KMS keys and grants]
  end
  SlimEntry --> Web
  LiveEntry --> Web
  Core --> SolverQueue
  Core --> MailQueue
  SolverQueue --> Solver
  MailQueue --> Mailer
  Mailer --> SES
  ECS1 --> Endpoints
  ECS2 --> Endpoints
  Endpoints --> ECR
  Endpoints --> SolverQueue
  Endpoints --> Artifacts
  Loki --> LokiArchive
  Tempo --> TempoArchive
  Prom --> BackupArchive
  Grafana --> BackupArchive
  Alertmanager --> BackupArchive
  KMS -. encrypts .-> Aurora
  KMS -. encrypts .-> Artifacts
  KMS -. encrypts .-> LokiArchive
  KMS -. encrypts .-> TempoArchive
  KMS -. encrypts .-> BackupArchive
```

The diagram shows alternatives, not simultaneously active ingress. `slim` exposes only Traefik on ports 80/443. `live` uses an ALB across at least two application AZs. Application services, PostgreSQL, SQS, and the Collector stay private. Security groups allow only named service-to-service flows. The observability host has no public listener; administration uses SSM or a separately approved private access path.

## Main choices

- Use classic ECS EC2 Auto Scaling group capacity providers on Graviton ARM64. EKS and long-term compute commitments are out of scope. Development may use Spot for interruption-tolerant work. Production has an On-Demand baseline. `live` has a pre-scaled minimum across two AZs and an explicit finite maximum.
- Use Aurora Serverless PostgreSQL with private access. Zero-ACU auto-pause is conditional on engine/version support and connection behavior. Storage and backups remain billable while compute is paused.
- Use SQS and DLQs for bounded jobs. Solver receives pseudonymized inputs and no database or Identity access. Mailer remains database-free; production SES delivery and caller authorization are not implemented.
- Use ECR as the proposed default registry, S3 for application artifacts/backups, IAM roles instead of long-lived workload keys, and KMS for encryption.
- Keep NAT Gateway out of permanent profiles. Use a public slim host with restrictive ingress, private live tasks with the required AWS endpoints, and an explicitly time-bounded egress path only when external OIDC/API calls require it.
- Use Traefik in low-cost `slim` and ALB for multi-AZ `live`. Do not expose Core gRPC, database, Collector, Prometheus, Loki, Tempo, Grafana, or Alertmanager publicly.
- Run production observability on a separate EC2 host in a different AZ from the primary application host, in the same region. Loki and Tempo use S3; Prometheus keeps its TSDB on encrypted local EBS and uses versioned S3 backups.

For mode transitions, recurring costs, restore procedures, and implementation ownership, see [FK-003](fk-003.md), [the cost model](cost-model.md), and [monitoring](../../infrastructure/monitoring/README.md). The design is not an AWS quote or evidence of deployed infrastructure. Current first-party constraints are collected in [FK-003 source notes](fk-003-source-notes.md).
