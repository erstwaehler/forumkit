variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "engine_version" {
  description = "Aurora PostgreSQL engine version (major.minor). Verified against DescribeDBEngineVersions by the cloud preflight before any write."
  type        = string
  default     = "17.7"
  validation {
    condition     = can(regex("^1[3-9]\\.[0-9]+$", var.engine_version))
    error_message = "engine_version must be an Aurora PostgreSQL major.minor version from 13 onward."
  }
}

variable "data_subnet_ids" {
  type = list(string)
  validation {
    condition     = length(var.data_subnet_ids) >= 2
    error_message = "Aurora requires private subnets in at least two AZs."
  }
}

variable "security_group_id" {
  description = "Database security group. Ingress is limited to Core and Identity by the network module."
  type        = string
}

variable "kms_key_arn" {
  type = string
}

variable "min_capacity" {
  description = "Minimum ACUs. 0 enables auto-pause when the engine version supports it."
  type        = number
  default     = 0
  validation {
    condition     = var.min_capacity >= 0 && var.min_capacity <= 16
    error_message = "min_capacity must be between 0 and 16 ACUs."
  }
}

variable "max_capacity" {
  description = "Explicit maximum ACUs. Unbounded capacity is not allowed."
  type        = number
  validation {
    condition     = var.max_capacity >= 1 && var.max_capacity <= 16
    error_message = "max_capacity must be set explicitly between 1 and 16 ACUs."
  }
}

variable "seconds_until_auto_pause" {
  description = "Idle seconds before auto-pause. AWS bounds: 300-86400."
  type        = number
  default     = 900
  validation {
    condition     = var.seconds_until_auto_pause >= 300 && var.seconds_until_auto_pause <= 86400
    error_message = "seconds_until_auto_pause must be between 300 and 86400."
  }
}

variable "storage_type" {
  description = "aurora (standard, pay per I/O) or aurora-iopt1 (I/O-Optimized)."
  type        = string
  default     = "aurora"
  validation {
    condition     = contains(["aurora", "aurora-iopt1"], var.storage_type)
    error_message = "storage_type must be aurora or aurora-iopt1."
  }
}

variable "backup_retention_days" {
  type    = number
  default = 7
  validation {
    condition     = var.backup_retention_days >= 1 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be between 1 and 35."
  }
}

variable "reader_count" {
  description = "Serverless readers for failover. 0 in Development."
  type        = number
  default     = 0
  validation {
    condition     = var.reader_count >= 0 && var.reader_count <= 1
    error_message = "reader_count must be 0 or 1."
  }
}

variable "iam_database_authentication" {
  description = "Enable IAM database authentication. Application support is not implemented yet."
  type        = bool
  default     = false
}
