# Offline mode plans for the Production app-runtime root.
# Runs with a mocked AWS provider: no credentials, no network calls, no state.
# Account ID 222222222222 and every ARN below are synthetic test fixtures.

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
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_ssm_parameters_by_path" {
    defaults = { names = [], values = [] }
  }

  # Well-formed computed values so provider-side ARN/ID validation passes.
  mock_resource "aws_service_discovery_http_namespace" {
    defaults = { arn = "arn:aws:servicediscovery:eu-central-1:222222222222:namespace/ns-0000000000000001", id = "ns-0000000000000001" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:222222222222:cluster/forumkit-prod" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/forumkit-prod-mock", id = "forumkit-prod-mock" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::222222222222:instance-profile/forumkit-prod-mock" }
  }
  mock_resource "aws_autoscaling_group" {
    defaults = { arn = "arn:aws:autoscaling:eu-central-1:222222222222:autoScalingGroup:00000000-0000-0000-0000-000000000001:autoScalingGroupName/forumkit-prod-mock" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0a000000000000001", latest_version = 1 }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:222222222222:task-definition/forumkit-prod-mock:1" }
  }
  mock_resource "aws_security_group" {
    defaults = { id = "sg-0f000000000000001", arn = "arn:aws:ec2:eu-central-1:222222222222:security-group/sg-0f000000000000001" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:222222222222:loadbalancer/app/forumkit-prod-public/0000000000000001", dns_name = "forumkit-prod-public.eu-central-1.elb.amazonaws.com" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:222222222222:targetgroup/forumkit-prod-web/0000000000000001" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:222222222222:listener/app/forumkit-prod-public/0000000000000001/0000000000000001" }
  }
  mock_resource "aws_eip" {
    defaults = { id = "eipalloc-0a000000000000001" }
  }
  mock_resource "aws_nat_gateway" {
    defaults = { id = "nat-0a000000000000001" }
  }
  mock_resource "aws_ecs_capacity_provider" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:222222222222:capacity-provider/forumkit-prod-mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:eu-central-1:222222222222:function:forumkit-prod-mock" }
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.app_persistent
  values = {
    names = [
      "/forumkit/prod/interfaces/app-persistent/vpc-id",
      "/forumkit/prod/interfaces/app-persistent/availability-zones",
      "/forumkit/prod/interfaces/app-persistent/public-subnet-ids",
      "/forumkit/prod/interfaces/app-persistent/app-subnet-ids",
      "/forumkit/prod/interfaces/app-persistent/app-route-table-ids",
      "/forumkit/prod/interfaces/app-persistent/sg-app-host",
      "/forumkit/prod/interfaces/app-persistent/sg-web",
      "/forumkit/prod/interfaces/app-persistent/sg-identity",
      "/forumkit/prod/interfaces/app-persistent/sg-core",
      "/forumkit/prod/interfaces/app-persistent/sg-database",
      "/forumkit/prod/interfaces/app-persistent/port-web-http",
      "/forumkit/prod/interfaces/app-persistent/port-identity-http",
      "/forumkit/prod/interfaces/app-persistent/port-core-grpc",
      "/forumkit/prod/interfaces/app-persistent/port-core-http",
      "/forumkit/prod/interfaces/app-persistent/port-postgres",
      "/forumkit/prod/interfaces/app-persistent/kms-key-arn",
      "/forumkit/prod/interfaces/app-persistent/ecr-web-url",
      "/forumkit/prod/interfaces/app-persistent/ecr-identity-url",
      "/forumkit/prod/interfaces/app-persistent/ecr-core-url",
      "/forumkit/prod/interfaces/app-persistent/ecr-web-arn",
      "/forumkit/prod/interfaces/app-persistent/ecr-identity-arn",
      "/forumkit/prod/interfaces/app-persistent/ecr-core-arn",
      "/forumkit/prod/interfaces/app-persistent/log-group-web",
      "/forumkit/prod/interfaces/app-persistent/log-group-identity",
      "/forumkit/prod/interfaces/app-persistent/log-group-core",
      "/forumkit/prod/interfaces/app-persistent/log-group-traefik",
      "/forumkit/prod/interfaces/app-persistent/log-group-solver",
      "/forumkit/prod/interfaces/app-persistent/log-group-mailer",
      "/forumkit/prod/interfaces/app-persistent/queue-solver-arn",
      "/forumkit/prod/interfaces/app-persistent/queue-mail-arn",
      "/forumkit/prod/interfaces/app-persistent/queue-results-arn",
      "/forumkit/prod/interfaces/app-persistent/queue-solver-url",
      "/forumkit/prod/interfaces/app-persistent/queue-mail-url",
      "/forumkit/prod/interfaces/app-persistent/queue-results-url",
      "/forumkit/prod/interfaces/app-persistent/worker-solver-role-arn",
      "/forumkit/prod/interfaces/app-persistent/worker-mailer-role-arn",
      "/forumkit/prod/interfaces/app-persistent/job-data-bucket-arn",
      "/forumkit/prod/interfaces/app-persistent/job-data-bucket",
      "/forumkit/prod/interfaces/app-persistent/artifacts-bucket",
    ]
    values = [
      "vpc-0a000000000000001",
      "eu-central-1a,eu-central-1b",
      "subnet-0a000000000000001,subnet-0a000000000000002",
      "subnet-0b000000000000001,subnet-0b000000000000002",
      "rtb-0a000000000000001,rtb-0a000000000000002",
      "sg-0a000000000000001",
      "sg-0a000000000000002",
      "sg-0a000000000000003",
      "sg-0a000000000000004",
      "sg-0a000000000000005",
      "3000",
      "3001",
      "50051",
      "7070",
      "5432",
      "arn:aws:kms:eu-central-1:222222222222:key/00000000-0000-0000-0000-000000000001",
      "222222222222.dkr.ecr.eu-central-1.amazonaws.com/forumkit/prod/web",
      "222222222222.dkr.ecr.eu-central-1.amazonaws.com/forumkit/prod/identity",
      "222222222222.dkr.ecr.eu-central-1.amazonaws.com/forumkit/prod/core",
      "arn:aws:ecr:eu-central-1:222222222222:repository/forumkit/prod/web",
      "arn:aws:ecr:eu-central-1:222222222222:repository/forumkit/prod/identity",
      "arn:aws:ecr:eu-central-1:222222222222:repository/forumkit/prod/core",
      "/forumkit/prod/web",
      "/forumkit/prod/identity",
      "/forumkit/prod/core",
      "/forumkit/prod/traefik",
      "/forumkit/prod/solver",
      "/forumkit/prod/mailer",
      "arn:aws:sqs:eu-central-1:222222222222:forumkit-prod-solver",
      "arn:aws:sqs:eu-central-1:222222222222:forumkit-prod-mail",
      "arn:aws:sqs:eu-central-1:222222222222:forumkit-prod-results",
      "https://sqs.eu-central-1.amazonaws.com/222222222222/forumkit-prod-solver",
      "https://sqs.eu-central-1.amazonaws.com/222222222222/forumkit-prod-mail",
      "https://sqs.eu-central-1.amazonaws.com/222222222222/forumkit-prod-results",
      "arn:aws:iam::222222222222:role/forumkit-prod-solver-worker",
      "arn:aws:iam::222222222222:role/forumkit-prod-mailer-worker",
      "arn:aws:s3:::forumkit-prod-job-data-222222222222",
      "forumkit-prod-job-data-222222222222",
      "forumkit-prod-artifacts-222222222222",
    ]
  }
}

variables {
  account_id           = "222222222222"
  expected_environment = "prod"
  images = {
    web      = { digest = "sha256:2222222222222222222222222222222222222222222222222222222222221111" }
    identity = { digest = "sha256:2222222222222222222222222222222222222222222222222222222222222222" }
    core     = { digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333" }
    traefik  = { repository = "docker.io/library/traefik", digest = "sha256:4444444444444444444444444444444444444444444444444444444444444444" }
  }
  secret_arns = {
    core_database_url     = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/database/core-app-AAAAAA"
    identity_database_url = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/database/identity-app-AAAAAA"
    better_auth_secret    = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/identity/better-auth-AAAAAA"
    grpc_ca_cert          = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/tls/grpc-ca-AAAAAA"
    core_server_cert      = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/tls/core-cert-AAAAAA"
    core_server_key       = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/tls/core-key-AAAAAA"
    web_client_cert       = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/tls/web-cert-AAAAAA"
    web_client_key        = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/tls/web-key-AAAAAA"
  }
  database_ca_bundle_parameter_arn = "arn:aws:ssm:eu-central-1:222222222222:parameter/forumkit/prod/public/rds-ca-bundle"
  public_hostname                  = "forum.example.org"
  acm_certificate_arn              = "arn:aws:acm:eu-central-1:222222222222:certificate/00000000-0000-0000-0000-000000000001"
}

run "dead_has_no_runtime" {
  command = plan

  variables {
    mode = "dead"
  }

  assert {
    condition     = output.public_ingress == "none"
    error_message = "dead must not have public ingress."
  }
  assert {
    condition     = length(output.autoscaling_group_names) == 0
    error_message = "dead must not have any EC2 Auto Scaling group."
  }
  assert {
    condition     = length(output.service_desired_counts) == 0
    error_message = "dead must not have ECS services."
  }
  assert {
    condition     = length(output.nat_gateway_ids) == 0 && length(output.interface_endpoint_ids) == 0
    error_message = "dead must not have NAT gateways or paid interface endpoints."
  }
  assert {
    condition     = length(module.workers.function_arns) == 0
    error_message = "dead must not run job workers."
  }
}

run "slim_capacity_stage_keeps_ingress_closed" {
  command = plan

  variables {
    mode            = "slim"
    ingress_enabled = false
  }

  assert {
    condition     = output.public_ingress == "none"
    error_message = "The capacity stage must not open ingress."
  }
  assert {
    condition     = keys(output.autoscaling_group_names) == ["primary"]
    error_message = "slim must run exactly one capacity pool."
  }
  assert {
    condition     = alltrue([for c in values(output.service_desired_counts) : c == 1])
    error_message = "slim runs one task per required service."
  }
  assert {
    condition     = length(output.nat_gateway_ids) == 0
    error_message = "slim must not create a NAT gateway."
  }
}

run "slim_ingress_uses_traefik" {
  command = plan

  variables {
    mode            = "slim"
    ingress_enabled = true
  }

  assert {
    condition     = output.public_ingress == "traefik"
    error_message = "slim ingress is Traefik."
  }
  assert {
    condition     = output.alb_dns_name == null
    error_message = "slim must not create an ALB."
  }
}

run "live_ingress_uses_alb_and_bounded_nat" {
  command = plan

  variables {
    mode            = "live"
    ingress_enabled = true
    jobs_enabled    = true
  }

  assert {
    condition     = output.public_ingress == "alb"
    error_message = "live ingress is the ALB."
  }
  assert {
    condition     = keys(output.autoscaling_group_names) == ["baseline"]
    error_message = "live uses the On-Demand baseline pool."
  }
  assert {
    condition     = alltrue([for c in values(output.service_desired_counts) : c >= 2])
    error_message = "live runs at least two tasks per service across two AZs."
  }
  assert {
    condition     = length(output.nat_gateway_ids) == 2
    error_message = "Production live uses one time-bounded NAT gateway per AZ."
  }
}

run "rejects_wrong_region" {
  command = plan

  variables {
    mode   = "dead"
    region = "eu-west-1"
  }

  expect_failures = [var.region]
}

run "rejects_cross_environment_use" {
  command = plan

  variables {
    mode                 = "dead"
    expected_environment = "dev"
  }

  expect_failures = [terraform_data.environment_guard]
}

run "rejects_development_role" {
  command = plan

  variables {
    mode     = "dead"
    role_arn = "arn:aws:iam::222222222222:role/forumkit-dev-apply"
  }

  expect_failures = [terraform_data.environment_guard]
}

run "rejects_wrong_account_credentials" {
  command = plan

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "999999999999" }
  }

  variables {
    mode = "dead"
  }

  expect_failures = [terraform_data.environment_guard]
}

run "rejects_jobs_in_dead" {
  command = plan

  variables {
    mode         = "dead"
    jobs_enabled = true
  }

  expect_failures = [terraform_data.mode_guards]
}

# Image-digest, secret-reference, and certificate guards are tested in
# modules/application/tests because expect_failures cannot reference
# resources inside child modules.
