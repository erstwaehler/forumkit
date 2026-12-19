# ForumKit OpenTofu foundation (FK-003A)

Status: implemented and validated offline. Nothing has been bootstrapped,
planned against an AWS account, applied, or destroyed. Account IDs are not
configured, so every command that would touch AWS refuses to run. The
architecture remains **proposed** until a reviewed apply.

## Layout

```text
infrastructure/opentofu/
  accounts.json                 account allow-list (null until assigned)
  modules/
    network/                    VPC, subnets, routes, S3 gateway, private zone, service SGs
    network-egress/             runtime NAT gateways and interface endpoints
    ecs-capacity/               ECS cluster, Graviton launch templates, ASGs, capacity providers
    application/                task definitions, services, IAM, Service Connect, Traefik/ALB gate
    database/                   Aurora Serverless v2 PostgreSQL, secret containers
    jobs/                       SQS queues + DLQs, worker roles
    job-workers/                runtime Lambda adapters (only with built artifacts)
    artifacts/                  KMS, ECR, job-data/artifact buckets, log groups
    o11y-storage/               Loki/Tempo/backup buckets, KMS, data volume
    o11y-runtime/               private observability host, SGs, attachment, Collector DNS
    interface-parameters/       /forumkit/<env>/interfaces/<boundary>/<name> writer
    account-bootstrap/          state bucket, KMS, access logs, GitHub OIDC roles
  bootstrap/{development,production}/
  environments/{development,production}/
    deployment.json             image digests and secret ARNs (non-secret references)
    eu-central-1/{app-persistent,app-runtime,o11y-persistent,o11y-runtime}/
  docs/
```

Development and Production roots are byte-identical except `settings.tf`
(sizes, CIDRs, Spot, NAT layout). A test enforces this. Every root commits the
same provider lockfile, with `h1:` hashes for `linux_amd64`, `linux_arm64`,
`darwin_amd64`, and `darwin_arm64`. OpenTofu is pinned to `>= 1.10, < 1.12`
and the AWS provider to `6.75.0`.

## State boundaries

| Root | Lifecycle tag | Changed by |
| --- | --- | --- |
| `bootstrap/<env>` | `bootstrap` | `cloud-bootstrap` only, with explicit approval |
| `app-persistent` | `persistent` | in-place updates only (Aurora warmth); deletes rejected by policy and IAM |
| `o11y-persistent` | `persistent` | in-place updates only |
| `app-runtime` | `runtime` | mode reconciliation |
| `o11y-runtime` | `runtime` | host state reconciliation; FK-003C owns the software |

Roots exchange only non-secret IDs through SSM; no root reads another's state.

## Modes

| Mode | Application | Ingress | Egress | Database |
| --- | --- | --- | --- | --- |
| `dead` | no ASG, no EC2, no services | none | none | may pause at 0 ACU |
| `slim` | one Graviton host in a public subnet (dev Spot, prod On-Demand), one task per service (`bridge`) | Traefik on 80/443 | host public IPv4 | pauses only without open connections |
| `live` | On-Demand baseline of 2 across two AZs, finite caps (dev 4, prod 6 hosts; ≤ 10 tasks per service), private `awsvpc` tasks | ALB (HTTPS, TLS 1.3 policy) | NAT (dev one, prod per AZ) | warm (0.5 / 1 ACU minimum) |

Sizes are test assumptions, not validated capacity.

## Commands

```sh
just --justfile justfiles/cloud.just --working-directory . cloud-check      # offline, no credentials
just cloud-bootstrap dev            # once per account (see docs/bootstrap.md)
just cloud dev dead|slim|live       # plan, approve each digest, apply in stages
just cloud-status dev               # desired vs observed, residual billable resources
just cloud-destroy dev              # runtime-only reconciliation to dead
just cloud-recover dev              # fence an interrupted controller, roll back
just cloud-approve prod <op> <digest> --ticket <change>   # production approver only
```

The same commands accept `prod`. The `just cloud...` forms work once the root
`Justfile` imports `justfiles/cloud.just` (integration step). Until then, use
`just --justfile justfiles/cloud.just --working-directory . <recipe>` or
`scripts/cloud/cloud <command>`.

## Safety properties (tested offline)

- Wrong account, wrong region, cross-environment variables or roles, and a dirty source tree fail before any write.
- Every plan is checked by policy before approval: no public database, gRPC, health, or SSH ports; no unbounded ASG, service, Aurora, or Lambda scaling; no IAM users, access keys, or key pairs; no secret material in state; no deletes in persistent roots or of protected types; no cross-account, cross-region, or cross-environment references; no NAT outside `live`; no paid endpoints in `dead`.
- No auto-approve flag exists. Each plan digest binds environment, account, region, root, stage, operation, source commit, state serial and lineage, variables, and the plan file hash. Production requires an approval record written by the approver role and the production apply role.
- One per-environment lock with fencing generations. Interrupted operations resume from the durable journal only after explicit, audited fencing; rollback intent is recorded before rollback side effects; rollback-only recovery.
- `dead` stops intake, drains jobs, freezes or adopts observability with a verified manifest (or records a verified no-data skip), then removes runtime and verifies the dead invariant. A freeze failure rolls back instead of tearing down.
- Rerunning a converged mode creates nothing and needs no approval.

## Docs

- [Bootstrap, recovery, migration](docs/bootstrap.md)
- [Network, ingress, egress, Aurora, TLS](docs/network.md)
- [Deployment procedure, images, database initialization](docs/deployment.md)
- [Jobs, queues, worker gates](docs/jobs.md)
- [Shared interfaces](docs/interfaces.md) and [lifecycle contract v1 with FK-003C](docs/lifecycle-contract.md)
- [Dated cost model, cheaper idle options, egress comparison](docs/cost-model.md)
- [First Development bootstrap and plan (proposal)](docs/first-dev-apply.md)
- [Sources and assumptions](docs/sources.md)
- [Integration notes (changes outside this boundary)](docs/integration-notes.md)

Design context: [FK-003](../../docs/architecture/fk-003.md),
[ADR 0010](../../docs/adr/0010-infrastructure-state-and-modes.md),
[AWS target](../../docs/architecture/aws-target.md).
