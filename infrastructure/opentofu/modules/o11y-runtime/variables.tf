variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "host_state" {
  description = "absent, stopped, or running. FK-003C freeze stops the host; this value then reconciles it."
  type        = string
  validation {
    condition     = contains(["absent", "stopped", "running"], var.host_state)
    error_message = "host_state must be absent, stopped, or running."
  }
}

variable "cloud_mode" {
  description = "Desired cloud mode from environment-control. The host cannot run while it is dead."
  type        = string
  validation {
    condition     = contains(["dead", "slim", "live"], var.cloud_mode)
    error_message = "cloud_mode must be dead, slim, or live."
  }
}

variable "vpc_id" {
  type = string
}

variable "subnet_id" {
  description = "Private app subnet in the observability AZ."
  type        = string
}

variable "availability_zone" {
  type = string
}

variable "primary_app_availability_zone" {
  type = string
}

variable "private_zone_id" {
  type = string
}

variable "private_zone_name" {
  type = string
}

variable "application_security_group_ids" {
  description = "Named application groups allowed to send OTLP (app_host, web, identity, core)."
  type        = map(string)
}

variable "core_metrics_security_group_ids" {
  description = "Groups fronting Core's private HTTP listener (core for live, app_host for slim)."
  type        = map(string)
}

variable "core_metrics_port" {
  type    = number
  default = 7070
}

variable "bucket_arns" {
  type = map(string)
}

variable "kms_key_arn" {
  type = string
}

variable "data_volume_id" {
  type = string
}

variable "ecr_repository_arns" {
  description = "ECR repositories holding pinned observability images (owned by FK-003C)."
  type        = list(string)
  default     = []
}

variable "instance_type" {
  type    = string
  default = "t4g.large"
}

variable "ami_id_override" {
  type    = string
  default = null
}

variable "host_user_data_base64" {
  description = "Host bootstrap supplied by FK-003C. null boots a bare host with no telemetry services."
  type        = string
  default     = null
}

variable "secret_arns" {
  description = "Observability secret containers from o11y-persistent: ingest and host."
  type        = map(string)
  validation {
    condition     = toset(keys(var.secret_arns)) == toset(["ingest", "host"])
    error_message = "secret_arns must contain exactly ingest and host."
  }
}

variable "control_bucket_arn" {
  description = "Bootstrap state bucket. The host may read only environment-control/<env>.json and locks/<env>.json."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:s3:::forumkit-(dev|prod)-tfstate-[0-9]{12}$", var.control_bucket_arn))
    error_message = "control_bucket_arn must be the ForumKit state bucket ARN."
  }
}
