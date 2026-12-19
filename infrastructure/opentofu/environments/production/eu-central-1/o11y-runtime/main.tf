# Observability runtime: the private host, its role, security group rules,
# data-volume attachment, and Collector DNS name. FK-003C owns the software
# on the host and the backup/freeze/restore commands; this root only
# reconciles host_state under the shared environment lock.

variable "host_state" {
  description = "absent, stopped, or running."
  type        = string
  default     = "absent"
}

variable "cloud_mode" {
  description = "Desired cloud mode read from environment-control by the controller."
  type        = string
}

variable "host_user_data_base64" {
  description = "Host bootstrap from FK-003C."
  type        = string
  default     = null
}

variable "image_repository_arns" {
  description = "ECR repositories for pinned observability images (FK-003C)."
  type        = list(string)
  default     = []
}

data "aws_ssm_parameters_by_path" "app_persistent" {
  path            = "/forumkit/${local.environment}/interfaces/app-persistent"
  with_decryption = false
}

data "aws_ssm_parameters_by_path" "o11y_persistent" {
  path            = "/forumkit/${local.environment}/interfaces/o11y-persistent"
  with_decryption = false
}

locals {
  p = {
    for i, n in nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.names) :
    element(split("/", n), length(split("/", n)) - 1) => nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.values[i])
  }
  s = {
    for i, n in nonsensitive(data.aws_ssm_parameters_by_path.o11y_persistent.names) :
    element(split("/", n), length(split("/", n)) - 1) => nonsensitive(data.aws_ssm_parameters_by_path.o11y_persistent.values[i])
  }

  azs            = split(",", local.p["availability-zones"])
  app_subnet_ids = split(",", local.p["app-subnet-ids"])
  o11y_az_index  = index(local.azs, local.s["availability-zone"])
}

# Root-level copy of the module guard so the rule is enforced and testable
# before any host resource is planned.
resource "terraform_data" "host_guard" {
  input = "${var.cloud_mode}/${var.host_state}"

  lifecycle {
    precondition {
      condition     = contains(["absent", "stopped", "running"], var.host_state)
      error_message = "host_state must be absent, stopped, or running."
    }
    precondition {
      condition     = !(var.host_state == "running" && var.cloud_mode == "dead")
      error_message = "The observability host cannot run while the desired cloud mode is dead. Transition to slim or live first."
    }
  }
}

module "host" {
  source = "../../../../modules/o11y-runtime"

  environment                   = local.environment
  host_state                    = var.host_state
  cloud_mode                    = var.cloud_mode
  vpc_id                        = local.p["vpc-id"]
  subnet_id                     = local.app_subnet_ids[local.o11y_az_index]
  availability_zone             = local.s["availability-zone"]
  primary_app_availability_zone = local.azs[0]
  private_zone_id               = local.p["private-zone-id"]
  private_zone_name             = local.p["private-zone-name"]
  application_security_group_ids = {
    app_host = local.p["sg-app-host"]
    web      = local.p["sg-web"]
    identity = local.p["sg-identity"]
    core     = local.p["sg-core"]
  }
  core_metrics_security_group_ids = {
    core     = local.p["sg-core"]
    app_host = local.p["sg-app-host"]
  }
  core_metrics_port = tonumber(local.p["port-core-http"])
  bucket_arns = {
    loki    = local.s["loki-bucket-arn"]
    tempo   = local.s["tempo-bucket-arn"]
    backups = local.s["backups-bucket-arn"]
  }
  kms_key_arn = local.s["kms-key-arn"]
  secret_arns = {
    ingest = local.s["secret-ingest-arn"]
    host   = local.s["secret-host-arn"]
  }
  control_bucket_arn    = "arn:aws:s3:::forumkit-${local.environment}-tfstate-${var.account_id}"
  data_volume_id        = local.s["data-volume-id"]
  ecr_repository_arns   = var.image_repository_arns
  instance_type         = local.o11y.instance_type
  host_user_data_base64 = var.host_user_data_base64

  depends_on = [terraform_data.host_guard]
}

module "interfaces" {
  source = "../../../../modules/interface-parameters"

  environment = local.environment
  boundary    = local.boundary

  values = merge(
    {
      "collector-sg-id"              = module.host.collector_security_group_id
      "collector-dns-name"           = module.host.collector_dns_name
      "collector-otlp-http-endpoint" = module.host.collector_otlp_http_endpoint
      "host-role-arn"                = module.host.host_role_arn
    },
    module.host.instance_id == null ? {} : { "instance-id" = module.host.instance_id },
  )
}

module "host_interfaces" {
  source = "../../../../modules/interface-parameters"

  environment = local.environment
  boundary    = "o11y"

  values = {
    "collector_private_dns" = module.host.collector_dns_name
    "collector_endpoint"    = module.host.collector_otlp_http_endpoint
  }
}
