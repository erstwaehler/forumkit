variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "kms_key_arn" {
  type = string
}

variable "job_data_bucket_arn" {
  type = string
}

variable "log_group_arns" {
  description = "Log group ARNs keyed by worker name (solver, mailer)."
  type        = map(string)
}

variable "queue_retention_seconds" {
  description = "Main queue retention. Bounded to 4 days because messages reference sensitive jobs."
  type        = number
  default     = 345600
  validation {
    condition     = var.queue_retention_seconds >= 3600 && var.queue_retention_seconds <= 345600
    error_message = "queue_retention_seconds must be between 1 hour and 4 days."
  }
}

variable "dlq_retention_seconds" {
  description = "DLQ retention. DLQs can hold sensitive job references; keep short."
  type        = number
  default     = 259200
  validation {
    condition     = var.dlq_retention_seconds >= 3600 && var.dlq_retention_seconds <= 604800
    error_message = "dlq_retention_seconds must be between 1 hour and 7 days."
  }
}

variable "max_receive_count" {
  description = "Deliveries before a message moves to the DLQ."
  type        = number
  default     = 5
  validation {
    condition     = var.max_receive_count >= 1 && var.max_receive_count <= 10
    error_message = "max_receive_count must be between 1 and 10."
  }
}

variable "solver_visibility_timeout_seconds" {
  description = "Must exceed the Solver Lambda timeout."
  type        = number
  default     = 960
  validation {
    condition     = var.solver_visibility_timeout_seconds >= 60 && var.solver_visibility_timeout_seconds <= 43200
    error_message = "solver_visibility_timeout_seconds must be between 60 and 43200."
  }
}

variable "mail_visibility_timeout_seconds" {
  type    = number
  default = 180
  validation {
    condition     = var.mail_visibility_timeout_seconds >= 30 && var.mail_visibility_timeout_seconds <= 43200
    error_message = "mail_visibility_timeout_seconds must be between 30 and 43200."
  }
}

variable "ses_identity_arns" {
  description = "Verified SES identities the Mailer may send through. Empty until SES production access is approved externally."
  type        = list(string)
  default     = []
}
