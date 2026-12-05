# FK-003 first-party source notes

Source check date: 2026-12-05. These references support the FK-003 proposals; they do not prove ForumKit infrastructure has been deployed or tested. No Frankfurt price estimate is included because it depends on workload sizing, retention, traffic, and selected endpoints.

## ECS, EC2, ARM64, and Spot

- [ECS capacity providers for EC2 workloads](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/asg-capacity-providers.html): EC2 capacity providers are backed by Auto Scaling groups. ECS managed scaling can manage their desired capacity; the group must have a positive maximum size, and AWS recommends a new empty group when creating a provider. Managed instance draining is recommended for graceful task shutdown. Capacity-provider strategies support ALB/NLB services; they do not support Classic Load Balancers.
- [ECS task definitions for EC2](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters_ec2.html) and [ARM task definitions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-arm-specifying.html): Linux task definitions can explicitly set `runtimePlatform.cpuArchitecture` to `ARM64`. This is a task placement declaration; the corresponding image and host capacity must also match.
- [EC2 Spot interruption notices](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-instance-termination-notices.html): an interruption notice is normally delivered two minutes before stop or termination, on a best-effort basis. Spot placement should therefore be limited to interruption-tolerant work and must handle replacement/retry.
- [ECS cluster capacity guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/capacity-cluster-best-practice.html): AWS recommends capacity providers to manage EC2 capacity. The architecture can use classic EC2 Auto Scaling group capacity providers while keeping Spot and On-Demand in separate, explicit capacity pools.

## Aurora Serverless and private service networking

- [Aurora Serverless v2 auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html): eligible engine versions can set minimum capacity to zero ACUs, pause after an idle interval, and resume on a connection. Compute capacity is not charged while paused. Eligibility depends on engine version and connection behavior; this does not remove storage, backup, or other cluster charges.
- [VPC gateway endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html): S3 and DynamoDB gateway endpoints provide private VPC routing without a NAT device and have no additional endpoint charge. Endpoint routes are associated with route tables; other AWS services and general internet traffic need separate egress paths.
- [AWS Well-Architected cost guidance for VPC endpoints](https://docs.aws.amazon.com/pdfs/wellarchitected/latest/cost-optimization-pillar/wellarchitected-cost-optimization-pillar.pdf#page=125) and [NAT gateway pricing behavior](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-pricing.html): gateway endpoints have no hourly charges; interface endpoints incur hourly and per-GB charges; NAT gateways incur hourly and per-GB processing charges. Compare these costs against the actual service set and traffic.
- [Working with an RDS DB instance in a VPC](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_VPC.WorkingWithRDSInstanceinaVPC.html): database connectivity depends on VPC reachability, routes, security groups, and the selected private/public access mode. The database should remain private; application access should be granted only from the required application security groups.

## Observability storage and recovery

- [Loki storage configuration](https://grafana.com/docs/loki/latest/configure/storage/): Loki supports S3 object storage for chunks and the TSDB single-store model for index and chunk data. Loki enforces configured retention for object storage; bucket lifecycle rules may be an additional safeguard. EC2 instance roles can provide S3 access without embedding static credentials.
- [Tempo configuration](https://grafana.com/docs/tempo/latest/configuration/): Tempo supports S3, other object stores, and local filesystem storage; the docs recommend object storage for production. Local disk remains an operational dependency for components and caches, so S3 does not eliminate host recovery needs.
- [Prometheus storage](https://prometheus.io/docs/prometheus/latest/storage/): Prometheus uses local TSDB storage and a WAL for un-compacted samples. Its documentation recommends snapshots for backups; excluding WAL/head files gives a coherent backup but loses the corresponding recent samples. Local storage is not replicated, and NFS/EFS is explicitly unsupported for TSDB reliability.
- [Prometheus `promtool` commands](https://prometheus.io/docs/prometheus/latest/command-line/promtool/): current command documentation includes `promtool tsdb list` and `promtool check healthy`. FK-003C must use commands supported by its pinned Prometheus release rather than assume a TSDB verification subcommand exists.

## Process Compose candidate

- [Process Compose project README](https://github.com/F1bonacc1/process-compose) describes a single-binary supervisor for non-containerized processes with dependency ordering, recovery policies, logs, readiness/liveness checks, TUI/CLI operation, and file watching. It supports REST control APIs and optional tokens, which should remain disabled/unbound in the local runner unless a narrowly scoped local use is proven necessary.
- This supports evaluating Process Compose as the local process supervisor, not assuming it already provides ForumKit's worktree isolation, port reservation, database lifecycle, or secure shutdown semantics. Those remain runner responsibilities and need a local proof against the actual services.

## Prex interface verified for ForumKit

- [Prex project configuration](https://prex.djl.foundation/docs/configuration/) documents `config/prex.toml`, named service graphs, dependency order, TCP/HTTP readiness, environment templates such as `{{host}}` and `{{port.role}}`, and a maximum of five distinct port roles per graph. It lists `PORT`, `PREX_PORT`, `PREX_PORT_<ROLE>`, and `PREX_URL_<SERVICE>` as values available to child processes.
- [Prex sessions](https://prex.djl.foundation/docs/sessions/) documents `start`, `list --json`, `status`, and `stop`. Session records include working directory, URLs, and log path. Stopping a session asks its worker to terminate child process groups and release its ports. The documented behavior requires ForumKit to select the session by verified worktree path and ID, not call global `stop-all`.
- The installed local CLI reported version `0.1.0`. Its help listed `start`, `list`, `status`, and `stop`; `prex list --json` returned an empty list in this checkout. No ForumKit Prex configuration exists yet.
- The checked Prex site and docs describe a local CLI/configuration contract. They do not document a hosted port-allocation API or credentials. FK-003 therefore uses the local CLI and does not invent an HTTP endpoint.

## OpenTofu state backend

- [OpenTofu S3 backend documentation](https://opentofu.org/docs/language/settings/backends/s3/) and [OpenTofu 1.10 release notes](https://opentofu.org/docs/v1.10/intro/whats-new/): native S3 state locking is enabled with `use_lockfile = true`. OpenTofu recommends S3 bucket versioning for state recovery and documents lifecycle management for accumulated lock-object versions. This makes a separate DynamoDB lock table unnecessary for the proposed initial state design.
- [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html): `If-None-Match: *` can prevent creation of a lock object when one already exists; `If-Match` can guard updates/deletes against an unexpected object version. The FK-003 environment-wide transition lock is proposed to use these conditions in addition to OpenTofu's per-state lockfile.
