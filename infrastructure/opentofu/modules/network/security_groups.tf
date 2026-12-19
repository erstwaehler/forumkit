# Stable service security groups.
#
# Security groups cost nothing, so their identity is persistent and other roots
# reference them by ID. Only named service-to-service flows are defined here.
# Rules that reference runtime-only groups (ALB, Collector, slim host database
# access) are created by the runtime root that owns that other side and are
# removed with it.

resource "aws_security_group" "app_host" {
  name        = "forumkit-${var.environment}-app-host"
  description = "ECS container instances. No ingress rules are defined persistently."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "forumkit-${var.environment}-app-host" }
}

resource "aws_security_group" "web" {
  name        = "forumkit-${var.environment}-web"
  description = "Web BFF tasks (awsvpc mode)."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "forumkit-${var.environment}-web" }
}

resource "aws_security_group" "identity" {
  name        = "forumkit-${var.environment}-identity"
  description = "Identity tasks (awsvpc mode)."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "forumkit-${var.environment}-identity" }
}

resource "aws_security_group" "core" {
  name        = "forumkit-${var.environment}-core"
  description = "Core gRPC tasks (awsvpc mode)."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "forumkit-${var.environment}-core" }
}

resource "aws_security_group" "database" {
  name        = "forumkit-${var.environment}-database"
  description = "Aurora PostgreSQL. Ingress only from Core and Identity."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "forumkit-${var.environment}-database" }
}

# Web -> Core gRPC (mTLS is enforced by the application in production).
resource "aws_vpc_security_group_ingress_rule" "core_from_web" {
  security_group_id            = aws_security_group.core.id
  referenced_security_group_id = aws_security_group.web.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.core_grpc
  to_port                      = local.ports.core_grpc
  description                  = "Core gRPC from Web only"
}

resource "aws_vpc_security_group_egress_rule" "web_to_core" {
  security_group_id            = aws_security_group.web.id
  referenced_security_group_id = aws_security_group.core.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.core_grpc
  to_port                      = local.ports.core_grpc
  description                  = "Web to Core gRPC"
}

# Web -> Identity HTTP.
resource "aws_vpc_security_group_ingress_rule" "identity_from_web" {
  security_group_id            = aws_security_group.identity.id
  referenced_security_group_id = aws_security_group.web.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.identity_http
  to_port                      = local.ports.identity_http
  description                  = "Identity HTTP from Web only"
}

resource "aws_vpc_security_group_egress_rule" "web_to_identity" {
  security_group_id            = aws_security_group.web.id
  referenced_security_group_id = aws_security_group.identity.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.identity_http
  to_port                      = local.ports.identity_http
  description                  = "Web to Identity HTTP"
}

# Core and Identity -> PostgreSQL. Database roles separate the two databases.
resource "aws_vpc_security_group_ingress_rule" "database_from_core" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_security_group.core.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.postgres
  to_port                      = local.ports.postgres
  description                  = "PostgreSQL from Core"
}

resource "aws_vpc_security_group_ingress_rule" "database_from_identity" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_security_group.identity.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.postgres
  to_port                      = local.ports.postgres
  description                  = "PostgreSQL from Identity"
}

resource "aws_vpc_security_group_egress_rule" "core_to_database" {
  security_group_id            = aws_security_group.core.id
  referenced_security_group_id = aws_security_group.database.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.postgres
  to_port                      = local.ports.postgres
  description                  = "Core to PostgreSQL"
}

resource "aws_vpc_security_group_egress_rule" "identity_to_database" {
  security_group_id            = aws_security_group.identity.id
  referenced_security_group_id = aws_security_group.database.id
  ip_protocol                  = "tcp"
  from_port                    = local.ports.postgres
  to_port                      = local.ports.postgres
  description                  = "Identity to PostgreSQL"
}

# HTTPS egress for AWS APIs (through the S3 gateway, the runtime NAT, or
# interface endpoints) and, for Identity, approved external OIDC issuers.
# Port 443 only; there is no all-ports egress rule on service groups.
resource "aws_vpc_security_group_egress_rule" "https" {
  for_each = {
    app_host = aws_security_group.app_host.id
    identity = aws_security_group.identity.id
    core     = aws_security_group.core.id
  }

  security_group_id = each.value
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "HTTPS egress to AWS APIs and approved issuers"
}
