# ADR 0007: `dead`, `slim`, and `live` operating modes

- Status: Proposed
- Date: 2026-12-02

## Context

ForumKit runs periodically, so permanent application compute, load balancers, and NAT would continue to incur cost while idle. Event operation still needs tested capacity, recovery, and a bounded scaling ceiling. Persistent data and runtime do not share the same deletion policy.

## Proposal

Use three modes in both Development and Production. `dead` has no running application or observability EC2 and no app ingress; it retains approved data, backups, keys, queues, artifacts, and state. `slim` runs one app EC2 host with Traefik and is explicitly single-AZ. `live` has a pre-scaled On-Demand baseline across at least two AZs, bounded autoscaling, and ALB ingress. Development can use Spot for retryable overflow or a disposable slim host.

Keep bootstrap state, application persistent resources, application runtime, observability persistent archives, and observability runtime in separate lifecycle states. `cloud-destroy` only reconciles the application runtime to `dead`. Removing data, backup buckets, encryption keys, or the state backend requires a separate reviewed action.

## Consequences

Idle EC2, ALB, NAT, public IPv4, and paid runtime endpoints can be removed. `dead` is not zero-cost: Aurora compute may remain if auto-pause is unavailable, and storage, backups, S3, ECR, KMS, DNS, SQS, audit logs, and support can continue charging. Transitions need a durable journal, state locking, health checks, and safe retry behavior. Exact cost estimates are pending.

See [FK-003](../architecture/fk-003.md) for mode semantics, lifecycle states, and transition behavior.
