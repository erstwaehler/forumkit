# Network, ingress, egress, and data access

Status: implemented as OpenTofu and validated offline with mocked plans. Not
deployed. Items marked **open** block a production-ready claim.

## Topology

Each environment has one VPC (`10.20.0.0/16` dev, `10.30.0.0/16` prod) in
`eu-central-1a` and `eu-central-1b`:

| Subnet tier | Routes | Used by |
| --- | --- | --- |
| public (`/20` per AZ) | Internet gateway; S3 gateway endpoint | slim host, ALB, NAT gateway |
| app (`/20` per AZ, one route table per AZ) | S3 gateway endpoint; a NAT default route only while `live` runs | live hosts and tasks, observability host, interface endpoints |
| data (`/20` per AZ) | none outside the VPC | Aurora |

The default security group has no rules. Persistent service security groups
(`app-host`, `web`, `identity`, `core`, `database`) are created by
`app-persistent` and referenced by ID through the SSM interface, so runtime
roots never read persistent state.

## Slim: public bridge host (evaluated and chosen)

- One Graviton host in public subnet A with an auto-assigned public IPv4. Tasks use `bridge` networking, so they egress through the host's public address. This matters because `awsvpc` task ENIs on EC2 never receive a public IP; private `awsvpc` tasks would need NAT or endpoints.
- Traefik runs as an ECS daemon in `host` network mode and is the only listener on 80/443. It discovers Web through the ECS provider (read-only, cluster-scoped IAM) and obtains certificates with ACME TLS-ALPN. Its HTTP access log and dashboard are disabled.
- Only 80 and 443 are open to `0.0.0.0/0`, and only while the ingress gate is open. Core gRPC (50051), Core HTTP (7070), Identity (3001), and PostgreSQL are never open to the internet. There is no SSH; management is SSM Session Manager.
- Limitation: on one host all tasks share the host ENI and security group. Isolation between Web, Identity, and Core relies on Core's production mTLS and on separate database roles, not on security groups. The database admits the host group only while `slim` runs.
- Limitation: the ACME account and certificates live on the host root volume. A replaced host re-issues certificates and is subject to Let's Encrypt rate limits.

## Live: private tasks with bounded egress (evaluated and chosen)

- Hosts and tasks run in the two app subnets with no public IPs. Tasks use `awsvpc` with per-service security groups: ALB → Web 3000, Web → Core 50051, Web → Identity 3001, Core/Identity → PostgreSQL 5432, Collector → Core 7070 (rule owned by `o11y-runtime`).
- The ALB is the only public entry. It has listeners only while the ingress gate is open: HTTPS 443 with `ELBSecurityPolicy-TLS13-1-2-2021-06`, and HTTP 80 redirecting to HTTPS. Target type `ip`, Web health check on `/`. `drop_invalid_header_fields` is on and access logs are off (privacy and cost).
- Egress: one NAT gateway in Development and one per AZ in Production, created only in `live` and removed on scale-down. NAT is needed because Identity must reach external school OIDC issuers, which no VPC endpoint can serve. A full private endpoint set (ECS ×3, ECR ×2, SSM ×3, Logs, Secrets Manager, KMS, STS, SQS, 13 endpoints × 2 AZ × 0.012 USD per hour) costs about 0.31 USD per hour, more than one NAT gateway at 0.052 USD per hour, and still cannot reach OIDC issuers. The S3 gateway endpoint is always present and free, and carries ECR layer downloads.
- Spot is not used for `live` services: Web, Identity, and Core are not retryable work. A Development Spot overflow pool can be added later for retryable work only.

## Service discovery and ALB targets

ECS Service Connect with an AWS Cloud Map HTTP namespace
(`svc.<env>.forumkit.internal`) in both modes. Clients use
`core.svc.<env>.forumkit.internal:50051` and
`identity.svc.<env>.forumkit.internal:3001`. Core's server certificate must
include that DNS name as a SAN. The ALB registers Web tasks by IP. Traefik
uses the ECS provider in `slim`.

## Ingress gate and ordering

`ingress_enabled` is a separate controller stage. Scale-up applies capacity
and services with the gate closed, waits until every required service is
running and healthy, then opens the gate (listeners or Traefik plus the
public rules). Scale-down closes the gate first, stops queue consumers, drains
in-flight jobs, freezes observability (for `dead`), and only then removes
capacity. In `live`, a closed gate means the ALB and target groups exist but
there is no listener and no public rule. A rerun of an already converged
running mode reconciles directly and never closes healthy ingress.

## Public Identity callback (**open**)

Identity stays private by default (`identity_public_callback = false`). When
enabled, `/api/auth/*` on the public hostname is routed to Identity (ALB
listener rule in `live`, Traefik router in `slim`) and Identity admits the ALB
group. Better Auth's base URL and trusted origin are set to the public
hostname. The callback path, provider configuration, cookie scope, and CSRF
review are not done, so production readiness cannot be claimed.

## Aurora auto-pause

The engine pin `17.7` is above the documented 0 ACU minimums (16.3, 15.7,
14.12, 13.15), and the module refuses `min_capacity = 0` on older minors. The
controller also checks `DescribeDBEngineVersions` and reports in status when
0 ACU is unavailable. The cluster avoids features that block pausing: no RDS
Proxy, logical replication explicitly off, no global database, and readers
only in promotion tier 1. In `dead` no task holds a connection, so the
cluster can pause after `seconds_until_auto_pause` (900 s dev, 1800 s prod).
In `slim`, application pools hold connections and keep at least 0.5 ACU
running; closing idle pool connections is an application change (see
integration notes). Health checks do not touch the database: Core's
healthcheck calls its own `/readyz`, Identity's container check calls
`/readyz`, and the ALB checks Web `/`. RDS's own health probes do not count as
activity. `live` deliberately disables auto-pause (`aurora_warm`).

## Database TLS and roles

`rds.force_ssl = 1` rejects plaintext. Services must use `sslmode=verify-full`
with the RDS CA bundle. The bundle is a public certificate referenced through
an SSM `String` parameter and written to `/run/forumkit/rds-ca.pem` by the
task's init container. Core and Identity have separate application and
migration roles, created by the separate initialization step in
[deployment](deployment.md#database-initialization).

## Collector endpoint contract (unchanged)

Applications send OTLP only to `collector.<env>.forumkit.internal` on 4317 or
4318, from the named application security groups. Only the Collector may reach
Core's 7070 listener. The observability host has no public IP; Grafana and the
data stores are reached through SSM port forwarding.
