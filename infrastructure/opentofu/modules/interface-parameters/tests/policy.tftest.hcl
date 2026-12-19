# Offline module checks with a mocked AWS provider and synthetic fixtures.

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
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/forumkit-dev-mock", id = "forumkit-dev-mock" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::111111111111:instance-profile/forumkit-dev-mock" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:111111111111:cluster/forumkit-dev" }
  }
  mock_resource "aws_autoscaling_group" {
    defaults = { arn = "arn:aws:autoscaling:eu-central-1:111111111111:autoScalingGroup:00000000-0000-0000-0000-000000000001:autoScalingGroupName/forumkit-dev-mock" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0a000000000000001", latest_version = 1 }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:111111111111:task-definition/forumkit-dev-mock:1" }
  }
  mock_resource "aws_security_group" {
    defaults = { id = "sg-0f000000000000001" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:loadbalancer/app/forumkit-dev-public/0000000000000001" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:targetgroup/forumkit-dev-web/0000000000000001" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:listener/app/forumkit-dev-public/0000000000000001/0000000000000001" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::forumkit-dev-mock-111111111111" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-mock", id = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:eu-central-1:111111111111:function:forumkit-dev-mock" }
  }
}

variables {
  environment = "dev"
  boundary    = "app-persistent"
}

run "accepts_ids_arns_and_private_dns" {
  command = plan

  variables {
    values = {
      "vpc-id"             = "vpc-0a000000000000001"
      "db-writer-endpoint" = "forumkit-dev.cluster-abcdefghijkl.eu-central-1.rds.amazonaws.com"
      "db-secret-arn"      = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/database/core-app-AAAAAA"
      "subnets"            = "subnet-0a000000000000001,subnet-0a000000000000002"
    }
  }

  assert {
    condition     = output.prefix == "/forumkit/dev/interfaces/app-persistent"
    error_message = "Parameters must use /forumkit/<env>/interfaces/<boundary>."
  }
}

run "rejects_connection_string" {
  command = plan

  variables {
    values = {
      "db-url" = "postgres://forumkit_core_app:not-a-real-password@db.internal:5432/forumkit_core"
    }
  }

  expect_failures = [var.values]
}

run "rejects_pem_material" {
  command = plan

  variables {
    values = {
      "ca" = "-----BEGIN CERTIFICATE-----"
    }
  }

  expect_failures = [var.values]
}

run "rejects_free_form_text" {
  command = plan

  variables {
    values = {
      "note" = "participant list for school A"
    }
  }

  expect_failures = [var.values]
}
