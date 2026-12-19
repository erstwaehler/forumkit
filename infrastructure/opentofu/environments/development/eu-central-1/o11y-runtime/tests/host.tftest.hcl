# Offline plans for the Development o11y-runtime root (synthetic fixtures).

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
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
    defaults = { arn = "arn:aws:iam::111111111111:role/forumkit-dev-o11y-host", id = "forumkit-dev-o11y-host" }
  }
  mock_resource "aws_instance" {
    defaults = { id = "i-0a000000000000001", private_ip = "10.20.80.10" }
  }
}

override_data {
  target = data.aws_ssm_parameters_by_path.app_persistent
  values = {
    names = [
      "/forumkit/dev/interfaces/app-persistent/vpc-id",
      "/forumkit/dev/interfaces/app-persistent/availability-zones",
      "/forumkit/dev/interfaces/app-persistent/app-subnet-ids",
      "/forumkit/dev/interfaces/app-persistent/private-zone-id",
      "/forumkit/dev/interfaces/app-persistent/private-zone-name",
      "/forumkit/dev/interfaces/app-persistent/sg-app-host",
      "/forumkit/dev/interfaces/app-persistent/sg-web",
      "/forumkit/dev/interfaces/app-persistent/sg-identity",
      "/forumkit/dev/interfaces/app-persistent/sg-core",
      "/forumkit/dev/interfaces/app-persistent/port-core-http",
    ]
    values = [
      "vpc-0a000000000000001",
      "eu-central-1a,eu-central-1b",
      "subnet-0b000000000000001,subnet-0b000000000000002",
      "Z0000000000000000001",
      "dev.forumkit.internal",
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
      "/forumkit/dev/interfaces/o11y-persistent/availability-zone",
      "/forumkit/dev/interfaces/o11y-persistent/kms-key-arn",
      "/forumkit/dev/interfaces/o11y-persistent/loki-bucket-arn",
      "/forumkit/dev/interfaces/o11y-persistent/tempo-bucket-arn",
      "/forumkit/dev/interfaces/o11y-persistent/backups-bucket-arn",
      "/forumkit/dev/interfaces/o11y-persistent/data-volume-id",
      "/forumkit/dev/interfaces/o11y-persistent/secret-ingest-arn",
      "/forumkit/dev/interfaces/o11y-persistent/secret-host-arn",
    ]
    values = [
      "eu-central-1b",
      "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000002",
      "arn:aws:s3:::forumkit-dev-o11y-loki-111111111111",
      "arn:aws:s3:::forumkit-dev-o11y-tempo-111111111111",
      "arn:aws:s3:::forumkit-dev-o11y-backups-111111111111",
      "vol-0a000000000000001",
      "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/o11y/ingest-AAAAAA",
      "arn:aws:secretsmanager:eu-central-1:111111111111:secret:forumkit/dev/o11y/host-AAAAAA",
    ]
  }
}

variables {
  account_id           = "111111111111"
  expected_environment = "dev"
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
    condition     = output.collector_dns_name == "collector.dev.forumkit.internal"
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
    condition     = module.host.collector_otlp_http_endpoint == "https://collector.dev.forumkit.internal:4318"
    error_message = "Applications must send OTLP over TLS (lifecycle contract v1)."
  }

  assert {
    condition     = module.host_interfaces.prefix == "/forumkit/dev/interfaces/o11y"
    error_message = "Host-facing names must be published on the o11y boundary."
  }
}
