output "state_bucket_name" {
  value = aws_s3_bucket.state.id
}

output "state_bucket_arn" {
  value = aws_s3_bucket.state.arn
}

output "state_kms_key_arn" {
  value = aws_kms_key.state.arn
}

output "role_arns" {
  value = { for k, r in aws_iam_role.this : k => r.arn }
}

output "access_log_bucket_name" {
  value = aws_s3_bucket.logs.id
}
