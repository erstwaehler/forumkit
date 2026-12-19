output "cluster_identifier" {
  value = aws_rds_cluster.this.cluster_identifier
}

output "cluster_arn" {
  value = aws_rds_cluster.this.arn
}

output "writer_endpoint" {
  description = "Private DNS name of the writer endpoint."
  value       = aws_rds_cluster.this.endpoint
}

output "reader_endpoint" {
  value = aws_rds_cluster.this.reader_endpoint
}

output "master_user_secret_arn" {
  description = "ARN only. The value is managed by RDS and never read by OpenTofu."
  value       = try(aws_rds_cluster.this.master_user_secret[0].secret_arn, null)
}

output "connection_secret_arns" {
  value = { for k, s in aws_secretsmanager_secret.connection : k => s.arn }
}

output "auto_pause_configured" {
  value = var.min_capacity == 0 && local.auto_pause_eligible
}
