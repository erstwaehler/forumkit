variable "environment" {
  description = "Environment this account hosts."
  type        = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "github_repository" {
  description = "owner/name of the repository trusted through GitHub OIDC."
  type        = string
  default     = "erstwaehler/forumkit"
  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must be owner/name."
  }
}

variable "create_github_oidc_provider" {
  description = "Create the account's GitHub OIDC provider. Set false if the account already has one."
  type        = bool
  default     = true
}

variable "operator_principal_arns" {
  description = "Short-lived operator roles (for example IAM Identity Center permission-set roles) allowed to assume plan roles, and dev apply/approver roles. Never long-lived users."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.operator_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/", a))])
    error_message = "operator_principal_arns must be IAM role ARNs, not users."
  }
}

variable "approver_principal_arns" {
  description = "Production approver roles (separate from operators). Production apply trusts only the protected GitHub environment."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for a in var.approver_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/", a))])
    error_message = "approver_principal_arns must be IAM role ARNs, not users."
  }
}

variable "state_version_retention_days" {
  description = "Approved recovery window for noncurrent state, lock, journal, and control versions."
  type        = number
  default     = 400
  validation {
    condition     = var.state_version_retention_days >= 90 && var.state_version_retention_days <= 3650
    error_message = "state_version_retention_days must be between 90 and 3650."
  }
}

variable "access_log_retention_days" {
  type    = number
  default = 400
  validation {
    condition     = var.access_log_retention_days >= 90 && var.access_log_retention_days <= 3650
    error_message = "access_log_retention_days must be between 90 and 3650."
  }
}
