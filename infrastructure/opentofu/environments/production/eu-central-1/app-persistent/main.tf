# Application persistent state: network identity, Aurora, queues, artifacts.
# Retained by dead, slim, live, and cloud-destroy. Never destroyed by a mode
# transition; the plan policy rejects any delete or replace in this root.

variable "aurora_warm" {
  description = "Keep Aurora above 0 ACU (live mode). The controller sets this per mode."
  type        = bool
  default     = false
}

variable "ses_identity_arns" {
  description = "Externally verified SES identities. Empty until SES production access is approved."
  type        = list(string)
  default     = []
}

module "network" {
  source = "../../../../modules/network"

  environment        = local.environment
  vpc_cidr           = local.vpc_cidr
  availability_zones = local.availability_zones
  private_zone_name  = local.private_zone_name
}

module "artifacts" {
  source = "../../../../modules/artifacts"

  environment        = local.environment
  log_retention_days = local.log_retention_days
}

module "database" {
  source = "../../../../modules/database"

  environment              = local.environment
  engine_version           = local.database.engine_version
  data_subnet_ids          = module.network.data_subnet_ids
  security_group_id        = module.network.security_group_ids.database
  kms_key_arn              = module.artifacts.kms_key_arn
  min_capacity             = var.aurora_warm ? local.database.warm_min_capacity : local.database.idle_min_capacity
  max_capacity             = local.database.max_capacity
  seconds_until_auto_pause = local.database.seconds_until_pause
  backup_retention_days    = local.database.backup_retention_days
  reader_count             = local.database.reader_count
  storage_type             = local.database.storage_type
}

module "jobs" {
  source = "../../../../modules/jobs"

  environment         = local.environment
  kms_key_arn         = module.artifacts.kms_key_arn
  job_data_bucket_arn = module.artifacts.job_data_bucket_arn
  log_group_arns = {
    solver = module.artifacts.log_group_arns["solver"]
    mailer = module.artifacts.log_group_arns["mailer"]
  }
  ses_identity_arns = var.ses_identity_arns
}

module "interfaces" {
  source = "../../../../modules/interface-parameters"

  environment = local.environment
  boundary    = local.boundary

  values = merge(
    {
      "vpc-id"              = module.network.vpc_id
      "availability-zones"  = join(",", module.network.availability_zones)
      "public-subnet-ids"   = join(",", module.network.public_subnet_ids)
      "app-subnet-ids"      = join(",", module.network.app_subnet_ids)
      "data-subnet-ids"     = join(",", module.network.data_subnet_ids)
      "app-route-table-ids" = join(",", module.network.app_route_table_ids)
      "private-zone-id"     = module.network.private_zone_id
      "private-zone-name"   = module.network.private_zone_name
      "kms-key-arn"         = module.artifacts.kms_key_arn
      "job-data-bucket-arn" = module.artifacts.job_data_bucket_arn
      "job-data-bucket"     = module.artifacts.job_data_bucket_name
      "artifacts-bucket"    = module.artifacts.artifacts_bucket_name
      "db-cluster-arn"      = module.database.cluster_arn
      "db-writer-endpoint"  = module.database.writer_endpoint
    },
    { for k, v in module.network.security_group_ids : "sg-${replace(k, "_", "-")}" => v },
    { for k, v in module.network.ports : "port-${replace(k, "_", "-")}" => tostring(v) },
    { for k, v in module.artifacts.ecr_repository_urls : "ecr-${k}-url" => v },
    { for k, v in module.artifacts.ecr_repository_arns : "ecr-${k}-arn" => v },
    { for k, v in module.artifacts.log_group_names : "log-group-${k}" => v },
    { for k, v in module.jobs.queue_arns : "queue-${k}-arn" => v },
    { for k, v in module.jobs.queue_urls : "queue-${k}-url" => v },
    { for k, v in module.jobs.worker_role_arns : "worker-${k}-role-arn" => v },
    { for k, v in module.database.connection_secret_arns : "db-secret-${k}-arn" => v },
  )
}
