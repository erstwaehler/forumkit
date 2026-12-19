# Offline plan for the Production app-persistent root. Mocked AWS provider;
# all IDs and ARNs are synthetic fixtures for account 222222222222.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "222222222222" }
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
    defaults = { arn = "arn:aws:kms:eu-central-1:222222222222:key/00000000-0000-0000-0000-000000000001", key_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-central-1:222222222222:repository/forumkit/prod/mock", repository_url = "222222222222.dkr.ecr.eu-central-1.amazonaws.com/forumkit/prod/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::forumkit-prod-mock-222222222222" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:222222222222:log-group:/forumkit/prod/mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:eu-central-1:222222222222:forumkit-prod-mock"
      id  = "https://sqs.eu-central-1.amazonaws.com/222222222222/forumkit-prod-mock"
      url = "https://sqs.eu-central-1.amazonaws.com/222222222222/forumkit-prod-mock"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/forumkit-prod-mock", id = "forumkit-prod-mock" }
  }
  mock_resource "aws_rds_cluster" {
    defaults = {
      arn      = "arn:aws:rds:eu-central-1:222222222222:cluster:forumkit-prod"
      id       = "forumkit-prod"
      endpoint = "forumkit-prod.cluster-abcdefghijkl.eu-central-1.rds.amazonaws.com"
      master_user_secret = [{
        secret_arn    = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:rds!cluster-mock-AAAAAA"
        kms_key_id    = "arn:aws:kms:eu-central-1:222222222222:key/00000000-0000-0000-0000-000000000001"
        secret_status = "active"
      }]
    }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/database/mock-AAAAAA" }
  }
}

variables {
  account_id           = "222222222222"
  expected_environment = "prod"
}

run "idle_database_can_pause" {
  command = plan

  assert {
    condition     = output.database_auto_pause_configured
    error_message = "Outside live, Aurora must be configured for 0 ACU auto-pause."
  }
  assert {
    condition     = output.interface_prefix == "/forumkit/prod/interfaces/app-persistent"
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
    expected_environment = "dev"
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
