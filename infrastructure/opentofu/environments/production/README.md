# Production account environment

Status: proposed target in `eu-central-1`. Production has a separate account, role, state backend, KMS keys, VPC, data, and approval boundary. No provider, state backend, credentials, or AWS resource exists in this repository yet.

All mode changes that write state require protected approval and a production-specific short-lived role. `slim` uses one On-Demand app host and Traefik. `live` uses a pre-scaled On-Demand baseline in at least two AZs, bounded autoscaling, an ALB, and a separate observability EC2 host in a different AZ from the primary application host. `dead` preserves data, backups, keys, state, and archive resources and stops both application and observability EC2.

No production use is ready. Identity provider setup, service authorization, Mailer SES transport, Solver implementation, ingress and egress review, Aurora sizing, privacy/controller approval, cost estimate, and recovery drills remain open.

See the [FK-003 production boundary and transition contract](../../../../docs/architecture/fk-003.md) and [monitoring recovery proposal](../../../monitoring/README.md).
