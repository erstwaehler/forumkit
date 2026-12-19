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
  environment                   = "dev"
  host_security_group_ids       = ["sg-0a000000000000001"]
  service_connect_namespace_arn = "arn:aws:servicediscovery:eu-central-1:111111111111:namespace/ns-0000000000000001"
  tags                          = { Project = "forumkit" }
  pools = {
    baseline = {
      instance_types = ["m7g.large"], subnet_ids = ["subnet-0b000000000000001"], public_ip = false, spot = false
      min_size       = 2, max_size = 4, desired_capacity = 2, root_volume_gb = 30, default_weight = 1, default_base = 1
    }
  }
}

run "bounded_graviton_pool_plans" {
  command = plan

  assert {
    condition     = keys(output.capacity_provider_names) == ["baseline"]
    error_message = "One capacity provider per pool."
  }
}

run "dead_has_no_pools" {
  command = plan

  variables {
    pools = {}
  }

  assert {
    condition     = length(output.autoscaling_group_names) == 0
    error_message = "No pools means no Auto Scaling groups."
  }
}

run "rejects_unbounded_pool" {
  command = plan

  variables {
    pools = {
      baseline = {
        instance_types = ["m7g.large"], subnet_ids = ["subnet-0b000000000000001"], public_ip = false, spot = false
        min_size       = 2, max_size = 50, desired_capacity = 2, root_volume_gb = 30, default_weight = 1, default_base = 1
      }
    }
  }

  expect_failures = [var.pools]
}

run "rejects_total_over_cap" {
  command = plan

  variables {
    max_instances_total = 4
    pools = {
      a = {
        instance_types = ["m7g.large"], subnet_ids = ["subnet-0b000000000000001"], public_ip = false, spot = false
        min_size       = 1, max_size = 3, desired_capacity = 1, root_volume_gb = 30, default_weight = 1, default_base = 1
      }
      b = {
        instance_types = ["m7g.large"], subnet_ids = ["subnet-0b000000000000001"], public_ip = false, spot = false
        min_size       = 0, max_size = 3, desired_capacity = 0, root_volume_gb = 30, default_weight = 0, default_base = 0
      }
    }
  }

  expect_failures = [var.pools]
}

run "rejects_x86_instances" {
  command = plan

  variables {
    pools = {
      baseline = {
        instance_types = ["m7i.large"], subnet_ids = ["subnet-0b000000000000001"], public_ip = false, spot = false
        min_size       = 1, max_size = 1, desired_capacity = 1, root_volume_gb = 30, default_weight = 1, default_base = 1
      }
    }
  }

  expect_failures = [var.pools]
}

run "rejects_spot_in_production" {
  command = plan

  variables {
    environment = "prod"
    pools = {
      primary = {
        instance_types = ["t4g.large"], subnet_ids = ["subnet-0a000000000000001"], public_ip = true, spot = true
        min_size       = 1, max_size = 1, desired_capacity = 1, root_volume_gb = 30, default_weight = 1, default_base = 1
      }
    }
  }

  expect_failures = [aws_launch_template.pool]
}
