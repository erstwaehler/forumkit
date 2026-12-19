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
  environment                    = "dev"
  ingress_enabled                = false
  cluster_arn                    = "arn:aws:ecs:eu-central-1:111111111111:cluster/forumkit-dev"
  cluster_name                   = "forumkit-dev"
  capacity_providers             = [{ name = "forumkit-dev-primary", weight = 1, base = 1 }]
  service_connect_namespace_arn  = "arn:aws:servicediscovery:eu-central-1:111111111111:namespace/ns-0000000000000001"
  service_connect_namespace_name = "svc.dev.forumkit.internal"
  vpc_id                         = "vpc-0a000000000000001"
  public_subnet_ids              = ["subnet-0a000000000000001", "subnet-0a000000000000002"]
  app_subnet_ids                 = ["subnet-0b000000000000001", "subnet-0b000000000000002"]
  security_group_ids = {
    app_host = "sg-0a000000000000001", web = "sg-0a000000000000002", identity = "sg-0a000000000000003"
    core     = "sg-0a000000000000004", database = "sg-0a000000000000005"
  }
  ports = { web_http = 3000, identity_http = 3001, core_grpc = 50051, core_http = 7070, postgres = 5432 }
  images = {
    web      = { repository = "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/web", digest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" }
    identity = { repository = "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/identity", digest = "sha256:2222222222222222222222222222222222222222222222222222222222222222" }
    core     = { repository = "111111111111.dkr.ecr.eu-central-1.amazonaws.com/forumkit/dev/core", digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333" }
    traefik  = { repository = "docker.io/library/traefik", digest = "sha256:4444444444444444444444444444444444444444444444444444444444444444" }
  }
  secret_arns = {
    core_database_url     = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:a-AAAAAA"
    identity_database_url = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:b-AAAAAA"
    better_auth_secret    = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:c-AAAAAA"
    grpc_ca_cert          = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:d-AAAAAA"
    core_server_cert      = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:e-AAAAAA"
    core_server_key       = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:f-AAAAAA"
    web_client_cert       = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:g-AAAAAA"
    web_client_key        = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:h-AAAAAA"
  }
  database_ca_bundle_parameter_arn = "arn:aws:ssm:eu-central-1:111111111111:parameter/forumkit/dev/public/rds-ca-bundle"
  kms_key_arn                      = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  log_group_names                  = { web = "/forumkit/dev/web", identity = "/forumkit/dev/identity", core = "/forumkit/dev/core", traefik = "/forumkit/dev/traefik" }
  ecr_repository_arns              = { web = "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/web", identity = "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/identity", core = "arn:aws:ecr:eu-central-1:111111111111:repository/forumkit/dev/core" }
  queue_arns                       = { solver = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-solver", mail = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-mail", results = "arn:aws:sqs:eu-central-1:111111111111:forumkit-dev-results" }
  job_data_bucket_arn              = "arn:aws:s3:::forumkit-dev-job-data-111111111111"
  public_hostname                  = "forum.example.org"
  acm_certificate_arn              = "arn:aws:acm:eu-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000001"
}

run "slim_public_rules_only_open_web_ports" {
  command = plan

  variables {
    mode            = "slim"
    ingress_enabled = true
  }

  assert {
    condition     = toset([for r in values(aws_vpc_security_group_ingress_rule.slim_public) : r.from_port]) == toset([80, 443])
    error_message = "The slim host may only expose ports 80 and 443 publicly."
  }
  assert {
    condition     = alltrue([for r in values(aws_vpc_security_group_ingress_rule.slim_public) : r.from_port == r.to_port])
    error_message = "Public rules must be single ports, never ranges."
  }
}

run "live_tasks_are_private" {
  command = plan

  variables {
    mode            = "live"
    ingress_enabled = true
  }

  assert {
    condition     = alltrue([for s in values(aws_ecs_service.service) : alltrue([for n in s.network_configuration : n.assign_public_ip == false])])
    error_message = "live tasks must not have public IPs."
  }
  assert {
    condition     = toset([for r in values(aws_vpc_security_group_ingress_rule.alb_public) : r.from_port]) == toset([80, 443])
    error_message = "Only the ALB is public, on 80 and 443."
  }
  assert {
    condition     = aws_lb.public[0].internal == false && length(aws_lb_listener.https) == 1
    error_message = "live ingress is a public ALB with an HTTPS listener."
  }
}

run "live_capacity_stage_has_no_listener" {
  command = plan

  variables {
    mode            = "live"
    ingress_enabled = false
  }

  assert {
    condition     = length(aws_lb_listener.https) == 0 && length(aws_lb_listener.http_redirect) == 0 && length(aws_vpc_security_group_ingress_rule.alb_public) == 0
    error_message = "A closed ingress gate means no listener and no public rule."
  }
}

run "rejects_missing_digest" {
  command = plan

  variables {
    mode   = "slim"
    images = {}
  }

  expect_failures = [terraform_data.guards]
}

run "rejects_missing_secret_reference" {
  command = plan

  variables {
    mode        = "slim"
    secret_arns = {}
  }

  expect_failures = [terraform_data.guards]
}

run "rejects_live_ingress_without_certificate" {
  command = plan

  variables {
    mode                = "live"
    ingress_enabled     = true
    acm_certificate_arn = null
  }

  expect_failures = [terraform_data.guards]
}

run "rejects_dead_with_ingress" {
  command = plan

  variables {
    mode            = "dead"
    ingress_enabled = true
  }

  expect_failures = [terraform_data.guards]
}

run "rejects_unbounded_live_scaling" {
  command = plan

  variables {
    mode = "live"
    live_scaling = {
      web      = { min = 2, max = 500 }
      identity = { min = 2, max = 4 }
      core     = { min = 2, max = 4 }
    }
  }

  expect_failures = [var.live_scaling]
}
