variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "repositories" {
  description = "ECR repositories, one per deployable image."
  type        = list(string)
  default     = ["web", "identity", "core", "solver", "mailer"]
}

variable "ecr_retained_images" {
  description = "Tagged images kept per repository."
  type        = number
  default     = 30
  validation {
    condition     = var.ecr_retained_images >= 5 && var.ecr_retained_images <= 200
    error_message = "ecr_retained_images must be between 5 and 200."
  }
}

variable "job_object_retention_days" {
  description = "Days before job input/output objects expire. Job objects carry pseudonymized references only."
  type        = number
  default     = 7
  validation {
    condition     = var.job_object_retention_days >= 1 && var.job_object_retention_days <= 30
    error_message = "job_object_retention_days must be between 1 and 30."
  }
}

variable "log_groups" {
  description = "Container log groups created under /forumkit/<env>/."
  type        = list(string)
  default     = ["web", "identity", "core", "traefik", "solver", "mailer"]
}

variable "log_retention_days" {
  description = "CloudWatch retention for container logs. Logs must never contain participant data."
  type        = number
  default     = 14
  validation {
    condition     = contains([1, 3, 5, 7, 14, 30], var.log_retention_days)
    error_message = "log_retention_days must be one of 1, 3, 5, 7, 14, or 30."
  }
}
