# Production account environment

Status: roots implemented and validated offline in `eu-central-1`; not
bootstrapped or applied. Production has a separate account, state backend,
roles, KMS keys, VPC (`10.30.0.0/16`), data, and approval boundary.

- `settings.tf` (identical in all four roots): `slim` uses one On-Demand `t4g.large`; `live` uses a 2-6 `m7g.large` On-Demand baseline with one NAT gateway per AZ; Aurora 0-8 ACU with one tier-1 reader, warm minimum 1 ACU in `live`; logs kept 30 days. No Spot.
- Every write runs as `forumkit-prod-apply`, which only the protected `production` GitHub environment can assume, and needs an approval record for each plan digest written by `forumkit-prod-approver`.

Not production-ready: Identity provider and public callback, service
authorization, Mailer SES transport, Solver, database initialization task,
egress review, Aurora sizing, privacy/controller approval, measured cost
estimate, and recovery drills remain open.

See the [OpenTofu README](../../README.md) and the
[monitoring recovery proposal](../../../monitoring/README.md).
