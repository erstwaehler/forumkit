# Development account environment

Status: proposed target in `eu-central-1`. Development has its own AWS account, role, state backend, KMS keys, VPC, synthetic data, and cost alarms. No provider, state backend, credentials, or resource exists in this repository yet.

The environment uses the shared modules and supports `dead`, `slim`, and `live`. Development may use Spot for interruption-tolerant application capacity. `live` remains time-bounded, multi-AZ, and capped. `dead` removes running EC2 and ingress while retaining persistent data, keys, queues, artifacts, backups, and state. No production data is copied into Development.

See the [FK-003 environment and mode contract](../../../../docs/architecture/fk-003.md) and [AWS target](../../../../docs/architecture/aws-target.md).
