# Offline mode plans for the Development app-runtime root.
# Runs with a mocked AWS provider: no credentials, no network calls, no state.
# Account ID 111111111111 and every ARN below are synthetic test fixtures.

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
    defaults = { arn = "arn:aws:servicediscovery:eu-central-1:111111111111:namespace/ns-0000000000000001", id = "ns-0000000000000001" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:111111111111:cluster/forumkit-dev" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/forumkit-dev-mock", id = "forumkit-dev-mock" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::111111111111:instance-profile/forumkit-dev-mock" }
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
    defaults = { id = "sg-0f000000000000001", arn = "arn:aws:ec2:eu-central-1:111111111111:security-group/sg-0f000000000000001" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:loadbalancer/app/forumkit-dev-public/0000000000000001", dns_name = "forumkit-dev-public.eu-central-1.elb.amazonaws.com" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:targetgroup/forumkit-dev-web/0000000000000001" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:111111111111:listener/app/forumkit-dev-public/0000000000000001/0000000000000001" }
  }
  mock_resource "aws_eip" {
    defaults = { id = "eipalloc-0a000000000000001" }
  }
  mock_resource "aws_nat_gateway" {
    defaults = { id = "nat-0a000000000000001" }
  }
  mock_resource "aws_ecs_capacity_provider" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:111111111111:capacity-provider/forumkit-dev-mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:eu-central-1:111111111111:function:forumkit-dev-mock" }
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.app_persistent
  values = {
    names = [
      "/forumkit/dev/interfaces/app-persistent/vpc-id",
      "/forumkit/dev/interfaces/app-persistent/availability-zones",
      "/forumkit/dev/interfaces/app-persistent/public-subnet-ids",
      "/forumkit/dev/interfaces/app-persistent/app-subnet-ids",
      "/forumkit/dev/interfaces/app-persistent/app-route-table-ids",
      "/forumkit/dev/interfaces/app-persistent/sg-app-host",
      "/forumkit/dev/interfaces/app-persistent/sg-web",
      "/forumkit/dev/interfaces/app-persistent/sg-identity",
      "/forumkit/dev/interfaces/app-persistent/sg-core",
      "/forumkit/dev/interfaces/app-persistent/sg-database",
      "/forumkit/dev/interfaces/app-persistent/port-web-http",
      "/forumkit/dev/interfaces/app-persistent/port-identity-http",
      "/forumkit/dev/interfaces/app-persistent/port-core-grpc",
      "/forumkit/dev/interfaces/app-persistent/port-core-http",
      "/forumkit/dev/interfaces/app-persistent/port-postgres",
      "/forumkit/dev/interfaces/app-persistent/kms-key-arn",
      "/forumkit/dev/interfaces/app-persistent/ecr-web-url",
      "/forumkit/dev/interfaces/app-persistent/ecr-identity-url",
      "/forumkit/dev/interfaces/app-persistent/ecr-core-url",
      "/forumkit/dev/interfaces/app-persistent/ecr-web-arn",
      "/forumkit/dev/interfaces/app-persistent/ecr-identity-arn",
      "/forumkit/dev/interfaces/app-persistent/ecr-core-arn",
      "/forumkit/dev/interfaces/app-persistent/log-group-web",
      "/forumkit/dev/interfaces/app-persistent/log-group-identity",
      "/forumkit/dev/interfaces/app-persistent/log-group-core",
      "/forumkit/dev/interfaces/app-persistent/log-group-traefik",
      "/forumkit/dev/interfaces/app-persistent/log-group-solver",
      "/forumkit/dev/interfaces/app-persistent/log-group-mailer",
      "/forumkit/dev/interfaces/app-persistent/queue-solver-arn",
      "/forumkit/dev/interfaces/app-persistent/queue-mail-arn",
      "/forumkit/dev/interfaces/app-persistent/queue-results-arn",
      "/forumkit/dev/interfaces/app-persistent/queue-solver-url",
      "/forumkit/dev/interfaces/app-persistent/queue-mail-url",
      "/forumkit/dev/interfaces/app-persistent/queue-results-url",
      "/forumkit/dev/interfaces/app-persistent/worker-solver-role-arn",
      "/forumkit/dev/interfaces/app-persistent/worker-mailer-role-arn",
      "/forumkit/dev/interfaces/app-persistent/job-data-bucket-arn",
      "/forumkit/dev/interfaces/app-persistent/job-data-bucket",
      "/forumkit/dev/interfaces/app-persistent/artifacts-bucket",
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
      "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001",
      "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/web",
      "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/identity",
      "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/core",
      "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/web",
      "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/identity",
      "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/core",
      "/forumkit/dev/web",
      "/forumkit/dev/identity",
      "/forumkit/dev/core",
      "/forumkit/dev/traefik",
      "/forumkit/dev/solver",
      "/forumkit/dev/mailer",
      "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-solver",
      "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-mail",
      "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-results",
      "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-solver",
      "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-mail",
      "https://sqs.eu-central-1.amazonaws.com/111111111111/forumkit-dev-results",
      "arn:aws:iam::111111111111:role/forumkit-dev-solver-worker",
      "arn:aws:iam::111111111111:role/forumkit-dev-mailer-worker",
      "arn:aws:s3:::forumkit-dev-job-data-111111111111",
      "forumkit-dev-job-data-111111111111",
      "forumkit-dev-artifacts-111111111111",
    ]
  }
}

variables {
  account_id           = "111111111111"
  expected_environment = "dev"
  images = {
    web      = { digest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" }
    identity = { digest = "sha256:2222222222222222222222222222222222222222222222222222222222222222" }
    core     = { digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333" }
    traefik  = { repository = "docker.io/library/traefik", digest = "sha256:4444444444444444444444444444444444444444444444444444444444444444" }
  }
  secret_arns = {
    core_database_url     = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/database/core-app-AAAAAA"
    identity_database_url = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/database/identity-app-AAAAAA"
    better_auth_secret    = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/identity/better-auth-AAAAAA"
    grpc_ca_cert          = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/tls/grpc-ca-AAAAAA"
    core_server_cert      = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/tls/core-cert-AAAAAA"
    core_server_key       = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/tls/core-key-AAAAAA"
    web_client_cert       = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/tls/web-cert-AAAAAA"
    web_client_key        = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/tls/web-key-AAAAAA"
  }
  database_ca_bundle_parameter_arn = "arn:aws:ssm:eu-central-1:111111111111:parameter/forumkit/dev/public/rds-ca-bundle"
  public_hostname                  = "forum.example.org"
  acm_certificate_arn              = "arn:aws:acm:eu-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000001"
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
    condition     = length(output.nat_gateway_ids) == 1
    error_message = "Development live uses exactly one time-bounded NAT gateway."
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
    expected_environment = "prod"
  }

  expect_failures = [terraform_data.environment_guard]
}

run "rejects_production_role" {
  command = plan

  variables {
    mode     = "dead"
    role_arn = "arn:aws:iam::111111111111:role/forumkit-prod-apply"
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
