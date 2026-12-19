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
  environment           = "dev"
  consumers_enabled     = true
  worker_role_arns      = { solver = "arn:aws:iam::111111111111:role/forumkit-dev-solver-worker", mailer = "arn:aws:iam::111111111111:role/forumkit-dev-mailer-worker" }
  queue_arns            = { solver = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-solver", mail = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-mail", results = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-results" }
  queue_urls            = { solver = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-solver", mail = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-mail", results = "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-results" }
  artifacts_bucket_name = "forumkit-dev-artifacts-111111111111"
  job_data_bucket_name  = "forumkit-dev-job-data-111111111111"
  kms_key_arn           = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  log_group_names       = { solver = "/forumkit/dev/solver", mailer = "/forumkit/dev/mailer" }
}

run "no_artifact_means_no_function" {
  command = plan

  assert {
    condition     = length(output.function_arns) == 0
    error_message = "Workers must not publish placeholder functions without a built artifact."
  }
}

run "rejects_unbounded_concurrency" {
  command = plan

  variables {
    artifacts = {
      solver = {
        s3_key  = "solver/solver.zip", s3_object_version = "v1", sha256_base64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        runtime = "provided.al2023", handler = "bootstrap", memory_mb = 512, timeout_seconds = 900, max_concurrency = 500
      }
      mailer = null
    }
  }

  expect_failures = [var.artifacts]
}
