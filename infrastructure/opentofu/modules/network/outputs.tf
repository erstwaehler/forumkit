output "vpc_id" {
  value = aws_vpc.this.id
}

output "vpc_cidr" {
  value = aws_vpc.this.cidr_block
}

output "availability_zones" {
  value = var.availability_zones
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "app_subnet_ids" {
  value = aws_subnet.app[*].id
}

output "data_subnet_ids" {
  value = aws_subnet.data[*].id
}

output "app_route_table_ids" {
  value = aws_route_table.app[*].id
}

output "private_zone_id" {
  value = aws_route53_zone.private.zone_id
}

output "private_zone_name" {
  value = aws_route53_zone.private.name
}

output "security_group_ids" {
  value = {
    app_host = aws_security_group.app_host.id
    web      = aws_security_group.web.id
    identity = aws_security_group.identity.id
    core     = aws_security_group.core.id
    database = aws_security_group.database.id
  }
}

output "ports" {
  value = local.ports
}
