# Public entry and the runtime security group rules that belong to it.
#
# The ALB and target groups exist for the whole live mode so services can
# register and pass health checks before any listener exists. Listeners and
# the 0.0.0.0/0 rules are created only when ingress_enabled is true, so
# "ingress closed" means no public listener at all.

locals {
  alb_enabled     = local.live
  public_ingress  = var.ingress_enabled && local.running
  slim_ingress    = local.public_ingress && local.slim
  live_ingress    = local.public_ingress && local.live
  public_ports    = toset(["80", "443"])
  identity_routed = local.live && var.identity_public_callback
}

# ---------------------------------------------------------------- slim

resource "aws_vpc_security_group_ingress_rule" "slim_public" {
  for_each = local.slim_ingress ? local.public_ports : toset([])

  security_group_id = var.security_group_ids.app_host
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
  description       = "Public HTTP(S) to Traefik on the slim host"

  depends_on = [aws_ecs_service.traefik]
}

# In bridge mode Core and Identity share the host ENI, so the database admits
# the host group while slim runs. The rule is removed with the slim runtime.
resource "aws_vpc_security_group_ingress_rule" "database_from_slim_host" {
  count = local.slim ? 1 : 0

  security_group_id            = var.security_group_ids.database
  referenced_security_group_id = var.security_group_ids.app_host
  ip_protocol                  = "tcp"
  from_port                    = var.ports.postgres
  to_port                      = var.ports.postgres
  description                  = "PostgreSQL from the slim host (bridge tasks)"
}

resource "aws_vpc_security_group_egress_rule" "slim_host_to_database" {
  count = local.slim ? 1 : 0

  security_group_id            = var.security_group_ids.app_host
  referenced_security_group_id = var.security_group_ids.database
  ip_protocol                  = "tcp"
  from_port                    = var.ports.postgres
  to_port                      = var.ports.postgres
  description                  = "Slim host to PostgreSQL"
}

# ---------------------------------------------------------------- live

resource "aws_security_group" "alb" {
  count = local.alb_enabled ? 1 : 0

  name        = "${local.name}-alb"
  description = "Public ALB. Listener ports open only while ingress is enabled."
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "alb_public" {
  for_each = local.live_ingress ? local.public_ports : toset([])

  security_group_id = aws_security_group.alb[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
  description       = "Public HTTP(S) to the ALB"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_web" {
  count = local.alb_enabled ? 1 : 0

  security_group_id            = aws_security_group.alb[0].id
  referenced_security_group_id = var.security_group_ids.web
  ip_protocol                  = "tcp"
  from_port                    = var.ports.web_http
  to_port                      = var.ports.web_http
  description                  = "ALB to Web"
}

resource "aws_vpc_security_group_ingress_rule" "web_from_alb" {
  count = local.alb_enabled ? 1 : 0

  security_group_id            = var.security_group_ids.web
  referenced_security_group_id = aws_security_group.alb[0].id
  ip_protocol                  = "tcp"
  from_port                    = var.ports.web_http
  to_port                      = var.ports.web_http
  description                  = "Web from the ALB only"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_identity" {
  count = local.identity_routed ? 1 : 0

  security_group_id            = aws_security_group.alb[0].id
  referenced_security_group_id = var.security_group_ids.identity
  ip_protocol                  = "tcp"
  from_port                    = var.ports.identity_http
  to_port                      = var.ports.identity_http
  description                  = "ALB to Identity callback route"
}

resource "aws_vpc_security_group_ingress_rule" "identity_from_alb" {
  count = local.identity_routed ? 1 : 0

  security_group_id            = var.security_group_ids.identity
  referenced_security_group_id = aws_security_group.alb[0].id
  ip_protocol                  = "tcp"
  from_port                    = var.ports.identity_http
  to_port                      = var.ports.identity_http
  description                  = "Identity callback route from the ALB"
}

resource "aws_lb" "public" {
  count = local.alb_enabled ? 1 : 0

  name                       = "${local.name}-public"
  load_balancer_type         = "application"
  internal                   = false
  subnets                    = var.public_subnet_ids
  security_groups            = [aws_security_group.alb[0].id]
  drop_invalid_header_fields = true
  idle_timeout               = 60
  enable_deletion_protection = false
}

resource "aws_lb_target_group" "web" {
  count = local.alb_enabled ? 1 : 0

  name                 = "${local.name}-web"
  port                 = var.ports.web_http
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30

  health_check {
    path                = "/"
    matcher             = "200-399"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_target_group" "identity" {
  count = local.identity_routed ? 1 : 0

  name                 = "${local.name}-identity"
  port                 = var.ports.identity_http
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30

  health_check {
    path    = "/readyz"
    matcher = "200"
  }
}

resource "aws_lb_listener" "https" {
  count = local.live_ingress ? 1 : 0

  load_balancer_arn = aws_lb.public[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.acm_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web[0].arn
  }

  depends_on = [aws_ecs_service.service]
}

resource "aws_lb_listener_rule" "identity_callback" {
  count = local.live_ingress && local.identity_routed ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 10

  condition {
    path_pattern {
      values = ["/api/auth/*"]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.identity[0].arn
  }
}

resource "aws_lb_listener" "http_redirect" {
  count = local.live_ingress ? 1 : 0

  load_balancer_arn = aws_lb.public[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }

  depends_on = [aws_ecs_service.service]
}
