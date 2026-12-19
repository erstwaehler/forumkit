# ECS cluster and classic EC2 Auto Scaling group capacity providers on
# Graviton (ARM64). Each entry in `pools` is one ASG plus one capacity
# provider. `dead` passes an empty map: no ASG, launch template, or EC2
# instance exists. The ECS cluster itself has no charge and is kept.

data "aws_partition" "current" {}

locals {
  name = "forumkit-${var.environment}"
}

resource "aws_ecs_cluster" "this" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "disabled"
  }

  service_connect_defaults {
    namespace = var.service_connect_namespace_arn
  }
}

# ---------------------------------------------------------------- Instance role

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "instance" {
  name                 = "${local.name}-ecs-instance"
  assume_role_policy   = data.aws_iam_policy_document.ec2_assume.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "instance" {
  for_each = {
    ecs = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
    ssm = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
  }

  role       = aws_iam_role.instance.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "instance" {
  name = "${local.name}-ecs-instance"
  role = aws_iam_role.instance.name
}

# ---------------------------------------------------------------- Launch templates

data "aws_ssm_parameter" "ecs_ami" {
  count = length(var.pools) > 0 ? 1 : 0
  name  = "/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id"
}

resource "aws_launch_template" "pool" {
  for_each = var.pools

  name_prefix   = "${local.name}-${each.key}-"
  image_id      = var.ami_id_override != null ? var.ami_id_override : data.aws_ssm_parameter.ecs_ami[0].value
  instance_type = each.value.instance_types[0]

  iam_instance_profile {
    arn = aws_iam_instance_profile.instance.arn
  }

  # No key pair: management is through SSM Session Manager only.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  network_interfaces {
    associate_public_ip_address = each.value.public_ip
    security_groups             = var.host_security_group_ids
    delete_on_termination       = true
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = each.value.root_volume_gb
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  monitoring {
    enabled = false
  }

  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euo pipefail
    cat >> /etc/ecs/ecs.config <<'CONFIG'
    ECS_CLUSTER=${aws_ecs_cluster.this.name}
    ECS_ENABLE_SPOT_INSTANCE_DRAINING=${each.value.spot ? "true" : "false"}
    ECS_AWSVPC_BLOCK_IMDS=true
    ECS_ENABLE_TASK_IAM_ROLE=true
    ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=true
    ECS_CONTAINER_INSTANCE_PROPAGATE_TAGS_FROM=ec2_instance
    ECS_INSTANCE_ATTRIBUTES={"forumkit.pool":"${each.key}"}
    CONFIG
    EOT
  )

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = "${local.name}-${each.key}", Pool = each.key })
  }

  tag_specifications {
    resource_type = "volume"
    tags          = merge(var.tags, { Name = "${local.name}-${each.key}" })
  }

  lifecycle {
    precondition {
      condition     = !each.value.spot || var.environment == "dev"
      error_message = "Spot capacity is only allowed in Development."
    }
  }
}

# ---------------------------------------------------------------- Auto Scaling

resource "aws_autoscaling_group" "pool" {
  for_each = var.pools

  name_prefix               = "${local.name}-${each.key}-"
  min_size                  = each.value.min_size
  max_size                  = each.value.max_size
  desired_capacity          = each.value.desired_capacity
  vpc_zone_identifier       = each.value.subnet_ids
  health_check_type         = "EC2"
  health_check_grace_period = 120
  protect_from_scale_in     = true
  capacity_rebalance        = each.value.spot
  default_cooldown          = 120

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = each.value.spot ? 0 : each.value.max_size
      on_demand_percentage_above_base_capacity = each.value.spot ? 0 : 100
      spot_allocation_strategy                 = "price-capacity-optimized"
    }

    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.pool[each.key].id
        version            = aws_launch_template.pool[each.key].latest_version
      }

      dynamic "override" {
        for_each = each.value.instance_types
        content {
          instance_type = override.value
        }
      }
    }
  }

  tag {
    key                 = "AmazonECSManaged"
    value               = "true"
    propagate_at_launch = true
  }

  dynamic "tag" {
    for_each = var.tags
    content {
      key                 = tag.key
      value               = tag.value
      propagate_at_launch = true
    }
  }

  lifecycle {
    # ECS managed scaling owns desired capacity after creation.
    ignore_changes = [desired_capacity]
  }
}

resource "aws_ecs_capacity_provider" "pool" {
  for_each = var.pools

  name = "${local.name}-${each.key}"

  auto_scaling_group_provider {
    auto_scaling_group_arn         = aws_autoscaling_group.pool[each.key].arn
    managed_termination_protection = "ENABLED"
    managed_draining               = "ENABLED"

    managed_scaling {
      status                    = "ENABLED"
      target_capacity           = 100
      minimum_scaling_step_size = 1
      maximum_scaling_step_size = 2
      instance_warmup_period    = 180
    }
  }
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = [for p in aws_ecs_capacity_provider.pool : p.name]

  dynamic "default_capacity_provider_strategy" {
    for_each = { for k, p in var.pools : k => p if p.default_weight > 0 }
    content {
      capacity_provider = aws_ecs_capacity_provider.pool[default_capacity_provider_strategy.key].name
      weight            = default_capacity_provider_strategy.value.default_weight
      base              = default_capacity_provider_strategy.value.default_base
    }
  }
}
