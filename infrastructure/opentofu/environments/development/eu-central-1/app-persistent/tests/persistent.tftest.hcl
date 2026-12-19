# Offline plan for the Development app-persistent root. Mocked AWS provider;
# all IDs and ARNs are synthetic fixtures for account 111111111111.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-central-1", name = "eu-central-1" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }

  mock_resource "aws_vpc" {
    defaults = { id = "vpc-0a000000000000001" }
  }
  mock_resource "aws_subnet" {
    defaults = { id = "subnet-0a000000000000001" }
  }
  mock_resource "aws_route_table" {
    defaults = { id = "rtb-0a000000000000001" }
  }
  mock_resource "aws_route53_zone" {
    defaults = { zone_id = "Z0000000000000000001" }
  }
  mock_resource "aws_security_group" {
    defaults = { id = "sg-0a000000000000001" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001", key_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/mock", repository_url = "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::forumkit-dev-mock-111111111111" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:111111111111:log-group:/forumkit/dev/mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-mock"
      id  = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-mock"
      url = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-mock"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/forumkit-dev-mock", id = "forumkit-dev-mock" }
  }
  mock_resource "aws_rds_cluster" {
    defaults = {
      arn      = "arn:aws:rds:eu-central-1:111111111111:cluster:forumkit-dev"
      id       = "forumkit-dev"
      endpoint = "forumkit-dev.cluster-abcdefghijkl.eu-central-1.rds.amazonaws.com"
      master_user_secret = [{
        secret_arn    = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:rds!cluster-mock-AAAAAA"
        kms_key_id    = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
        secret_status = "active"
      }]
    }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/database/mock-AAAAAA" }
  }
}

variables {
  account_id           = "111111111111"
  expected_environment = "dev"
}

run "idle_database_can_pause" {
  command = plan

  assert {
    condition     = output.database_auto_pause_configured
    error_message = "Outside live, Aurora must be configured for 0 ACU auto-pause."
  }
  assert {
    condition     = output.interface_prefix == "/forumkit/dev/interfaces/app-persistent"
    error_message = "Interfaces must use the /forumkit/<env>/interfaces/<boundary> contract."
  }
  assert {
    condition     = module.database.writer_endpoint != null
    error_message = "The database writer endpoint must be published as private DNS."
  }
}

run "live_keeps_database_warm" {
  command = plan

  variables {
    aurora_warm = true
  }

  assert {
    condition     = !output.database_auto_pause_configured
    error_message = "live must keep Aurora above 0 ACU."
  }
}

run "rejects_cross_environment_use" {
  command = plan

  variables {
    expected_environment = "prod"
  }

  expect_failures = [terraform_data.environment_guard]
}

run "rejects_wrong_region" {
  command = plan

  variables {
    region = "us-east-1"
  }

  expect_failures = [var.region]
}
