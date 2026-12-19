variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  type    = string
  default = "eu-central-1"
  validation {
    condition     = var.region == "eu-central-1"
    error_message = "ForumKit infrastructure is restricted to eu-central-1."
  }
}

variable "expected_environment" {
  type = string
}

variable "github_repository" {
  type    = string
  default = "erstwaehler/forumkit"
}

variable "create_github_oidc_provider" {
  type    = bool
  default = true
}

variable "operator_principal_arns" {
  type    = list(string)
  default = []
}

variable "approver_principal_arns" {
  type    = list(string)
  default = []
}

data "aws_caller_identity" "current" {}

resource "terraform_data" "environment_guard" {
  input = "${local.environment}/${var.account_id}"

  lifecycle {
    precondition {
      condition     = var.expected_environment == local.environment
      error_message = "Cross-environment use: this bootstrap belongs to ${local.environment}."
    }
    precondition {
      condition     = data.aws_caller_identity.current.account_id == var.account_id
      error_message = "The active credentials belong to a different AWS account than account_id."
    }
  }
}
