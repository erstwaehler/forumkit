# Observability persistent state: Loki/Tempo/backup buckets, KMS key, and the
# host data volume. Retained by freeze and every application mode change.

variable "retention_controller_role_arns" {
  description = "FK-003C retention controller role(s) allowed to delete object versions. The apply role is always included."
  type        = list(string)
  default     = []
}

data "aws_ssm_parameters_by_path" "app_persistent" {
  path            = "/forumkit/${local.environment}/interfaces/app-persistent"
  with_decryption = false
}

locals {
  p = {
    for i, n in nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.names) :
    element(split("/", n), length(split("/", n)) - 1) => nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.values[i])
  }

  # The observability AZ is the second application AZ, distinct from the
  # primary application host's AZ (index 0).
  o11y_az = split(",", local.p["availability-zones"])[1]
}

module "storage" {
  source = "../../../../modules/o11y-storage"

  environment       = local.environment
  availability_zone = local.o11y_az
  data_volume_gb    = local.o11y.data_volume_gb
  version_admin_principal_arns = concat(
    ["arn:aws:iam::${var.account_id}:role/forumkit-${local.environment}-apply"],
    var.retention_controller_role_arns,
  )
}

module "interfaces" {
  source = "../../../../modules/interface-parameters"

  environment = local.environment
  boundary    = local.boundary

  values = {
    "kms-key-arn"        = module.storage.kms_key_arn
    "loki-bucket-arn"    = module.storage.bucket_arns["loki"]
    "tempo-bucket-arn"   = module.storage.bucket_arns["tempo"]
    "backups-bucket-arn" = module.storage.bucket_arns["backups"]
    "loki-bucket"        = module.storage.bucket_names["loki"]
    "tempo-bucket"       = module.storage.bucket_names["tempo"]
    "backups-bucket"     = module.storage.bucket_names["backups"]
    "data-volume-id"     = module.storage.data_volume_id
    "availability-zone"  = module.storage.availability_zone
  }
}
