# Development settings. This file is identical in all four Development roots
# and is the ONLY file that differs from the matching Production root
# (enforced by scripts/cloud/src/roots.test.ts). Sizes are test assumptions,
# not validated capacity.

locals {
  environment        = "dev"
  vpc_cidr           = "10.20.0.0/16"
  availability_zones = ["eu-central-1a", "eu-central-1b"]
  private_zone_name  = "dev.forumkit.internal"
  service_namespace  = "svc.dev.forumkit.internal"
  log_retention_days = 7

  database = {
    engine_version        = "17.7"
    idle_min_capacity     = 0
    warm_min_capacity     = 0.5
    max_capacity          = 4
    seconds_until_pause   = 900
    backup_retention_days = 3
    reader_count          = 0
    storage_type          = "aurora"
  }

  capacity_caps = {
    per_pool = 4
    total    = 4
  }

  # slim: one interruptible host. Development may use Spot.
  slim_pool = {
    instance_types = ["t4g.medium", "t4g.large"]
    spot           = true
    root_volume_gb = 30
  }

  # live: On-Demand baseline across two AZs with a finite maximum.
  live_pool = {
    instance_types = ["m7g.large"]
    min_size       = 2
    max_size       = 4
    root_volume_gb = 30
  }

  live_egress = "nat_single_az"

  live_scaling = {
    web      = { min = 2, max = 4 }
    identity = { min = 2, max = 3 }
    core     = { min = 2, max = 4 }
  }

  # Observability host without NAT (slim): AWS APIs through interface
  # endpoints in the observability AZ only while the host runs.
  o11y_endpoints_without_nat = ["ssm", "ssmmessages", "ec2messages", "ecr.api", "ecr.dkr", "secretsmanager"]

  o11y = {
    instance_type  = "t4g.medium"
    data_volume_gb = 30
  }
}
