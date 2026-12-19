provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project     = "forumkit"
      Environment = local.environment
      ManagedBy   = "opentofu"
      Lifecycle   = "bootstrap"
    }
  }
}
