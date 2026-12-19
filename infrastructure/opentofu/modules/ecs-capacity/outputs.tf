output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "cluster_arn" {
  value = aws_ecs_cluster.this.arn
}

output "capacity_provider_names" {
  value = { for k, p in aws_ecs_capacity_provider.pool : k => p.name }
}

output "autoscaling_group_names" {
  value = { for k, g in aws_autoscaling_group.pool : k => g.name }
}

output "instance_role_arn" {
  value = aws_iam_role.instance.arn
}
