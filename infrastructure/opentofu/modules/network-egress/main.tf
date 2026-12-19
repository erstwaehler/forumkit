# Runtime-only egress for private subnets.
#
# `dead` and `slim` pass egress_mode = "none" and an empty endpoint list, so
# no NAT gateway, Elastic IP, or paid interface endpoint exists. `live` uses a
# time-bounded NAT gateway because Identity needs external OIDC egress, which
# no VPC endpoint can provide, and because one NAT is cheaper than the dozen
# per-AZ interface endpoints ECS/ECR/SSM/Logs/Secrets would otherwise need
# (see docs/network.md). Interface endpoints are available for the
# observability host when it runs without NAT.

locals {
  nat_azs = (
    var.egress_mode == "nat_per_az" ? range(length(var.public_subnet_ids)) :
    var.egress_mode == "nat_single_az" ? [0] : []
  )
}

resource "aws_eip" "nat" {
  for_each = toset([for i in local.nat_azs : tostring(i)])

  domain = "vpc"
  tags   = { Name = "forumkit-${var.environment}-nat-${each.key}" }
}

resource "aws_nat_gateway" "this" {
  for_each = aws_eip.nat

  allocation_id = each.value.id
  subnet_id     = var.public_subnet_ids[tonumber(each.key)]
  tags          = { Name = "forumkit-${var.environment}-nat-${each.key}" }
}

resource "aws_route" "nat" {
  count = length(local.nat_azs) > 0 ? length(var.app_route_table_ids) : 0

  route_table_id         = var.app_route_table_ids[count.index]
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id = (
    var.egress_mode == "nat_per_az"
    ? aws_nat_gateway.this[tostring(count.index)].id
    : aws_nat_gateway.this["0"].id
  )
}

resource "aws_security_group" "endpoints" {
  count = length(var.interface_endpoints) > 0 ? 1 : 0

  name        = "forumkit-${var.environment}-interface-endpoints"
  description = "Interface endpoints. HTTPS from named client groups only."
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "endpoints" {
  for_each = length(var.interface_endpoints) > 0 ? var.endpoint_client_security_group_ids : {}

  security_group_id            = aws_security_group.endpoints[0].id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  description                  = "HTTPS from ${each.key}"
}

data "aws_region" "current" {}

resource "aws_vpc_endpoint" "interface" {
  for_each = toset(var.interface_endpoints)

  vpc_id              = var.vpc_id
  service_name        = "com.amazonaws.${data.aws_region.current.region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  private_dns_enabled = true
  subnet_ids          = var.endpoint_subnet_ids
  security_group_ids  = [aws_security_group.endpoints[0].id]

  tags = { Name = "forumkit-${var.environment}-${each.key}" }
}
