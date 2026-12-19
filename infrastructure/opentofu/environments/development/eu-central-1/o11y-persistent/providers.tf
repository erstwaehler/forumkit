locals {
  boundary      = "o11y-persistent"
  lifecycle_tag = "persistent"
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  dynamic "assume_role" {
    for_each = var.role_arn == null ? [] : [var.role_arn]
    content {
      role_arn     = assume_role.value
      session_name = "forumkit-${local.environment}-${local.boundary}"
      duration     = "1h"
    }
  }

  default_tags {
    tags = {
      Project     = "forumkit"
      Environment = local.environment
      ManagedBy   = "opentofu"
      Lifecycle   = local.lifecycle_tag
    }
  }
}
