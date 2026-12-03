# ADR 0007: Dormant, Development and Event profiles

- Status: Proposed
- Date: 2026-12-02

## Context

The event is periodic; permanent compute, load balancers and NAT would continue to incur cost while idle. The event profile still needs tested capacity and recovery.

## Proposal

Design separate Dormant, Development and Event operational profiles. Dormant removes application instances, ALB and NAT Gateway by default, while explicitly retaining only approved storage, backups, keys, queues and artifacts. Development is temporary and uses synthetic data. Event is pre-scaled, monitored, backed up and rehearsed.

## Consequences

Compute can be controlled by schedule, but Dormant is not automatically free: storage, backups, logging, KMS, DNS, registry, endpoints and support can remain billable. A profile transition needs idempotent automation, readiness checks and an owner. Exact cost estimates are pending.
