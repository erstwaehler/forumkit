# Offline plans for the Production o11y-runtime root (synthetic fixtures).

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
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
  mock_resource "aws_security_group" {
    defaults = { id = "sg-0c000000000000001" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/forumkit-prod-o11y-host", id = "forumkit-prod-o11y-host" }
  }
  mock_resource "aws_instance" {
    defaults = { id = "i-0a000000000000001", private_ip = "10.30.80.10" }
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.app_persistent
  values = {
    names = [
      "/forumkit/prod/interfaces/app-persistent/vpc-id",
      "/forumkit/prod/interfaces/app-persistent/availability-zones",
      "/forumkit/prod/interfaces/app-persistent/app-subnet-ids",
      "/forumkit/prod/interfaces/app-persistent/private-zone-id",
      "/forumkit/prod/interfaces/app-persistent/private-zone-name",
      "/forumkit/prod/interfaces/app-persistent/sg-app-host",
      "/forumkit/prod/interfaces/app-persistent/sg-web",
      "/forumkit/prod/interfaces/app-persistent/sg-identity",
      "/forumkit/prod/interfaces/app-persistent/sg-core",
      "/forumkit/prod/interfaces/app-persistent/port-core-http",
    ]
    values = [
      "vpc-0a000000000000001",
      "eu-central-1a,eu-central-1b",
      "subnet-0b000000000000001,subnet-0b000000000000002",
      "Z0000000000000000001",
      "prod.forumkit.internal",
      "sg-0a000000000000001",
      "sg-0a000000000000002",
      "sg-0a000000000000003",
      "sg-0a000000000000004",
      "7070",
    ]
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.o11y_persistent
  values = {
    names = [
      "/forumkit/prod/interfaces/o11y-persistent/availability-zone",
      "/forumkit/prod/interfaces/o11y-persistent/kms-key-arn",
      "/forumkit/prod/interfaces/o11y-persistent/loki-bucket-arn",
      "/forumkit/prod/interfaces/o11y-persistent/tempo-bucket-arn",
      "/forumkit/prod/interfaces/o11y-persistent/backups-bucket-arn",
      "/forumkit/prod/interfaces/o11y-persistent/data-volume-id",
      "/forumkit/prod/interfaces/o11y-persistent/secret-ingest-arn",
      "/forumkit/prod/interfaces/o11y-persistent/secret-host-arn",
    ]
    values = [
      "eu-central-1b",
      "arn:aws:kms:eu-central-1:222222222222:key/00000000-0000-0000-0000-000000000002",
      "arn:aws:s3:::forumkit-prod-o11y-loki-222222222222",
      "arn:aws:s3:::forumkit-prod-o11y-tempo-222222222222",
      "arn:aws:s3:::forumkit-prod-o11y-backups-222222222222",
      "vol-0a000000000000001",
      "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/o11y/ingest-AAAAAA",
      "arn:aws:secretsmanager:eu-central-1:222222222222:secret:forumkit/prod/o11y/host-AAAAAA",
    ]
  }
}

variables {
  account_id           = "222222222222"
  expected_environment = "prod"
}

run "never_used_stack_has_no_host" {
  command = plan

  variables {
    host_state = "absent"
    cloud_mode = "dead"
  }

  assert {
    condition     = output.instance_id == null
    error_message = "An absent observability stack must not create an EC2 instance."
  }
  assert {
    condition     = output.collector_dns_name == "collector.prod.forumkit.internal"
    error_message = "The private Collector endpoint contract must be preserved."
  }
}

run "frozen_host_is_allowed_in_dead" {
  command = plan

  variables {
    host_state = "stopped"
    cloud_mode = "dead"
  }

  assert {
    condition     = output.instance_id != null
    error_message = "A frozen host keeps its instance and attached volume."
  }
}

run "running_host_in_slim" {
  command = plan

  variables {
    host_state = "running"
    cloud_mode = "slim"
  }

  assert {
    condition     = output.instance_id != null
    error_message = "A running host must exist."
  }
}

run "rejects_running_host_while_dead" {
  command = plan

  variables {
    host_state = "running"
    cloud_mode = "dead"
  }

  expect_failures = [terraform_data.host_guard]
}

run "publishes_tls_collector_endpoint_for_the_host_contract" {
  command = plan

  variables {
    host_state = "absent"
    cloud_mode = "dead"
  }

  assert {
    condition     = module.host.collector_otlp_http_endpoint == "https://collector.prod.forumkit.internal:4318"
    error_message = "Applications must send OTLP over TLS (lifecycle contract v1)."
  }

  assert {
    condition     = module.host_interfaces.prefix == "/forumkit/prod/interfaces/o11y"
    error_message = "Host-facing names must be published on the o11y boundary."
  }
}
