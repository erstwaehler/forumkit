variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "availability_zone" {
  description = "Observability AZ. Must differ from the primary application AZ."
  type        = string
}

variable "data_volume_gb" {
  description = "Encrypted gp3 volume for Prometheus TSDB, WALs, queues, Grafana and Alertmanager state."
  type        = number
  default     = 50
  validation {
    condition     = var.data_volume_gb >= 20 && var.data_volume_gb <= 500
    error_message = "data_volume_gb must be between 20 and 500."
  }
}

variable "version_admin_principal_arns" {
  description = "IAM role ARN patterns allowed to delete object versions or change lifecycle/versioning: the FK-003C retention controller and the deployment role."
  type        = list(string)

  validation {
    condition     = length(var.version_admin_principal_arns) > 0 && alltrue([for a in var.version_admin_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/", a))])
    error_message = "version_admin_principal_arns must list IAM role ARNs in this account."
  }
}
