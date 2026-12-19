# Offline plan for the Production o11y-persistent root (synthetic fixtures).

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "222222222222" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:222222222222:key/00000000-0000-0000-0000-000000000002", key_id = "00000000-0000-0000-0000-000000000002" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::forumkit-prod-o11y-mock-222222222222" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/o11y/mock-AAAAAA" }
  }
  mock_resource "aws_ebs_volume" {
    defaults = { id = "vol-0a000000000000001" }
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.app_persistent
  values = {
    names  = ["/forumkit/prod/interfaces/app-persistent/availability-zones"]
    values = ["eu-central-1a,eu-central-1b"]
  }
}

variables {
  account_id           = "222222222222"
  expected_environment = "prod"
}

run "storage_in_secondary_az" {
  command = plan

  assert {
    condition     = module.storage.availability_zone == "eu-central-1b"
    error_message = "Observability storage must live in the AZ distinct from the primary application AZ."
  }
}

run "rejects_cross_environment_use" {
  command = plan

  variables {
    expected_environment = "dev"
  }

  expect_failures = [terraform_data.environment_guard]
}
