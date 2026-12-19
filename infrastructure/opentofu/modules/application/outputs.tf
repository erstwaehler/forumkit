output "service_names" {
  value = { for k, s in aws_ecs_service.service : k => s.name }
}

output "desired_counts" {
  value = { for k, s in aws_ecs_service.service : k => s.desired_count }
}

output "alb_dns_name" {
  description = "Public ALB DNS name (live only). Point the public hostname here outside this repository."
  value       = try(aws_lb.public[0].dns_name, null)
}

output "public_ingress" {
  value = local.public_ingress ? (local.live ? "alb" : "traefik") : "none"
}

output "task_role_arns" {
  value = { for k, r in aws_iam_role.task : k => r.arn }
}
