# Bootstrap for the ForumKit production AWS account.
#
# First run (one-time, controlled): scripts/cloud bootstrap generates a
# temporary local-backend override, plans, and after approval applies with
# local state. It then migrates the state into the new bucket with
# `tofu init -migrate-state`, verifies the remote copy, and only then removes
# the local file. See docs/bootstrap.md for recovery and migration.

locals {
  environment = "prod"
}

module "account" {
  source = "../../modules/account-bootstrap"

  environment                 = local.environment
  github_repository           = var.github_repository
  create_github_oidc_provider = var.create_github_oidc_provider
  operator_principal_arns     = var.operator_principal_arns
  approver_principal_arns     = var.approver_principal_arns
}
