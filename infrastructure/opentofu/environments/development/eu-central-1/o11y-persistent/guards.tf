variable "account_id" {
  description = "The only AWS account this root may touch (allowed_account_ids)."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Must be eu-central-1."
  type        = string
  default     = "eu-central-1"
  validation {
    condition     = var.region == "eu-central-1"
    error_message = "ForumKit infrastructure is restricted to eu-central-1."
  }
}

variable "expected_environment" {
  description = "Environment the controller intends to change. Must match this root."
  type        = string
  validation {
    condition     = contains(["dev", "prod"], var.expected_environment)
    error_message = "expected_environment must be dev or prod."
  }
}

variable "role_arn" {
  description = "Short-lived deployment role to assume, or null when the session already uses it."
  type        = string
  default     = null
  validation {
    condition     = var.role_arn == null || can(regex("^arn:aws:iam::[0-9]{12}:role/forumkit-(dev|prod)-(plan|apply)$", var.role_arn))
    error_message = "role_arn must be a ForumKit plan or apply role."
  }
}

data "aws_caller_identity" "current" {}

resource "terraform_data" "environment_guard" {
  input = "${local.environment}/${var.account_id}/${var.region}"

  lifecycle {
    precondition {
      condition     = var.expected_environment == local.environment
      error_message = "Cross-environment use: this root belongs to ${local.environment}, but expected_environment is ${var.expected_environment}."
    }
    precondition {
      condition     = data.aws_caller_identity.current.account_id == var.account_id
      error_message = "The active credentials belong to a different AWS account than account_id."
    }
    precondition {
      condition     = var.role_arn == null || strcontains(coalesce(var.role_arn, "-"), ":role/forumkit-${local.environment}-")
      error_message = "role_arn belongs to a different environment."
    }
    precondition {
      condition     = var.role_arn == null || strcontains(coalesce(var.role_arn, "-"), ":${var.account_id}:")
      error_message = "role_arn belongs to a different account."
    }
  }
}
