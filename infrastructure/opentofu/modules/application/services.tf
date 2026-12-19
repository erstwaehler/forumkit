resource "aws_ecs_service" "service" {
  for_each = local.services

  name                    = each.key
  cluster                 = var.cluster_arn
  task_definition         = aws_ecs_task_definition.service[each.key].arn
  desired_count           = local.desired_count[each.key]
  enable_execute_command  = false
  enable_ecs_managed_tags = true
  propagate_tags          = "SERVICE"
  wait_for_steady_state   = true

  # A single slim host cannot run two copies during a deployment.
  deployment_minimum_healthy_percent = local.live ? 100 : 0
  deployment_maximum_percent         = local.live ? 200 : 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  dynamic "capacity_provider_strategy" {
    for_each = var.capacity_providers
    content {
      capacity_provider = capacity_provider_strategy.value.name
      weight            = capacity_provider_strategy.value.weight
      base              = capacity_provider_strategy.value.base
    }
  }

  dynamic "network_configuration" {
    for_each = local.live ? [1] : []
    content {
      subnets          = var.app_subnet_ids
      security_groups  = [var.security_group_ids[each.key]]
      assign_public_ip = false
    }
  }

  dynamic "ordered_placement_strategy" {
    for_each = local.live ? [1] : []
    content {
      type  = "spread"
      field = "attribute:ecs.availability-zone"
    }
  }

  service_connect_configuration {
    enabled   = true
    namespace = var.service_connect_namespace_arn

    dynamic "service" {
      for_each = each.key == "web" ? [] : [1]
      content {
        port_name      = local.containers[each.key].port_name
        discovery_name = each.key
        client_alias {
          port     = local.containers[each.key].port
          dns_name = "${each.key}.${var.service_connect_namespace_name}"
        }
      }
    }
  }

  dynamic "load_balancer" {
    for_each = local.live && each.key == "web" ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.web[0].arn
      container_name   = "web"
      container_port   = var.ports.web_http
    }
  }

  dynamic "load_balancer" {
    for_each = local.live && each.key == "identity" && var.identity_public_callback ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.identity[0].arn
      container_name   = "identity"
      container_port   = var.ports.identity_http
    }
  }

  depends_on = [aws_iam_role_policy.execution]
}

# Live scaling: finite caps per service, CPU target tracking.
resource "aws_appautoscaling_target" "service" {
  for_each = local.live ? local.services : toset([])

  service_namespace  = "ecs"
  resource_id        = "service/${var.cluster_name}/${aws_ecs_service.service[each.key].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.live_scaling[each.key].min
  max_capacity       = var.live_scaling[each.key].max
}

resource "aws_appautoscaling_policy" "cpu" {
  for_each = aws_appautoscaling_target.service

  name               = "${local.name}-${each.key}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = each.value.service_namespace
  resource_id        = each.value.resource_id
  scalable_dimension = each.value.scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# Traefik: one instance per slim host, the only public listener.
resource "aws_ecs_service" "traefik" {
  count = length(aws_ecs_task_definition.traefik)

  name                    = "traefik"
  cluster                 = var.cluster_arn
  task_definition         = aws_ecs_task_definition.traefik[0].arn
  launch_type             = "EC2"
  scheduling_strategy     = "DAEMON"
  enable_execute_command  = false
  enable_ecs_managed_tags = true
  propagate_tags          = "SERVICE"
  wait_for_steady_state   = true

  # Ingress opens only after the application services are steady.
  depends_on = [aws_ecs_service.service]
}
