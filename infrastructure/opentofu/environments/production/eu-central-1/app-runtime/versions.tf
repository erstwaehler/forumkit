terraform {
  required_version = ">= 1.10.0, < 1.12.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
    }
  }

  # Partial configuration. scripts/cloud supplies bucket, key, region, and
  # kms_key_id for the verified account; use_lockfile enables native S3
  # locking. There is no workspace-based environment selection.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}
