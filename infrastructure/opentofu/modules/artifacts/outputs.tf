output "kms_key_arn" {
  value = aws_kms_key.app.arn
}

output "ecr_repository_urls" {
  value = { for k, r in aws_ecr_repository.service : k => r.repository_url }
}

output "ecr_repository_arns" {
  value = { for k, r in aws_ecr_repository.service : k => r.arn }
}

output "job_data_bucket_arn" {
  value = aws_s3_bucket.this["job-data"].arn
}

output "job_data_bucket_name" {
  value = aws_s3_bucket.this["job-data"].bucket
}

output "artifacts_bucket_arn" {
  value = aws_s3_bucket.this["artifacts"].arn
}

output "artifacts_bucket_name" {
  value = aws_s3_bucket.this["artifacts"].bucket
}

output "log_group_names" {
  value = { for k, g in aws_cloudwatch_log_group.service : k => g.name }
}

output "log_group_arns" {
  value = { for k, g in aws_cloudwatch_log_group.service : k => g.arn }
}
