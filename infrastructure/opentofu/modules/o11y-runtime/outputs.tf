output "collector_security_group_id" {
  value = aws_security_group.collector.id
}

output "collector_dns_name" {
  value = "collector.${var.private_zone_name}"
}

output "collector_otlp_http_endpoint" {
  value = "https://collector.${var.private_zone_name}:4318"
}

output "instance_id" {
  value = try(aws_instance.host[0].id, null)
}

output "host_role_arn" {
  value = aws_iam_role.host.arn
}
