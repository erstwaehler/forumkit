# Production settings. This file is identical in all four Production roots
# and is the ONLY file that differs from the matching Development root
# (enforced by scripts/cloud/src/roots.test.ts). Sizes are test assumptions,
# not validated capacity.

locals {
  environment        = "prod"
  vpc_cidr           = "10.30.0.0/16"
  availability_zones = ["eu-central-1a", "eu-central-1b"]
  private_zone_name  = "prod.forumkit.internal"
  service_namespace  = "svc.prod.forumkit.internal"
  log_retention_days = 30

  database = {
    engine_version        = "17.7"
    idle_min_capacity     = 0
    warm_min_capacity     = 1
    max_capacity          = 8
    seconds_until_pause   = 1800
    backup_retention_days = 14
    reader_count          = 1
    storage_type          = "aurora"
  }

  capacity_caps = {
    per_pool = 6
    total    = 6
  }

  # slim: one On-Demand host. No Spot in Production.
  slim_pool = {
    instance_types = ["t4g.large"]
    spot           = false
    root_volume_gb = 30
  }

  live_pool = {
    instance_types = ["m7g.large"]
    min_size       = 2
    max_size       = 6
    root_volume_gb = 40
  }

  live_egress = "nat_per_az"

  live_scaling = {
    web      = { min = 2, max = 6 }
    identity = { min = 2, max = 4 }
    core     = { min = 2, max = 6 }
  }

  o11y_endpoints_without_nat = ["ssm", "ssmmessages", "ec2messages", "ecr.api", "ecr.dkr", "secretsmanager"]

  o11y = {
    instance_type  = "t4g.large"
    data_volume_gb = 100
  }
}
