# Development account environment

Status: roots implemented and validated offline in `eu-central-1`; not
bootstrapped or applied. Development has its own AWS account, state backend,
roles, KMS keys, VPC (`10.20.0.0/16`), synthetic data, and approvals.

- `settings.tf` (identical in all four roots): `slim` may use Spot (`t4g.medium`/`t4g.large`); `live` uses a 2-4 `m7g.large` On-Demand baseline with one time-bounded NAT gateway; Aurora 0-4 ACU, warm minimum 0.5 ACU in `live`; logs kept 7 days.
- `deployment.json`: image digests and secret ARNs (references only; empty until images and secrets exist).
- Approvals: each plan digest via `--approve` or interactive confirmation. No production data is ever copied here.

See the [OpenTofu README](../../README.md).
