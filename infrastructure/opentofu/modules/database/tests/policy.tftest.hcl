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
  environment       = "dev"
  data_subnet_ids   = ["subnet-0c000000000000001", "subnet-0c000000000000002"]
  security_group_id = "sg-0a000000000000005"
  kms_key_arn       = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  max_capacity      = 4
}

run "private_encrypted_pausable_cluster" {
  command = plan

  assert {
    condition     = aws_rds_cluster_instance.writer.publicly_accessible == false
    error_message = "The database must never be publicly accessible."
  }
  assert {
    condition     = aws_rds_cluster.this.storage_encrypted && aws_rds_cluster.this.deletion_protection
    error_message = "Aurora must be encrypted and deletion protected."
  }
  assert {
    condition     = aws_rds_cluster.this.manage_master_user_password
    error_message = "The master password must be managed by RDS, never generated into state."
  }
  assert {
    condition     = aws_rds_cluster.this.serverlessv2_scaling_configuration[0].min_capacity == 0
    error_message = "Idle Aurora must allow 0 ACU auto-pause."
  }
  assert {
    condition     = output.auto_pause_configured
    error_message = "17.7 is eligible for auto-pause."
  }
}

run "rejects_unbounded_capacity" {
  command = plan

  variables {
    max_capacity = 256
  }

  expect_failures = [var.max_capacity]
}

run "rejects_pause_on_ineligible_version" {
  command = plan

  variables {
    engine_version = "15.4"
    min_capacity   = 0
  }

  expect_failures = [aws_rds_cluster.this]
}
