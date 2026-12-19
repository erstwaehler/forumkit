terraform {
  required_version = ">= 1.10.0, < 1.12.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.75.0, < 7.0.0"
    }
  }
}
