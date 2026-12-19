output "kms_key_arn" {
  value = aws_kms_key.o11y.arn
}

output "bucket_arns" {
  value = { for k, b in aws_s3_bucket.this : k => b.arn }
}

output "bucket_names" {
  value = { for k, b in aws_s3_bucket.this : k => b.bucket }
}

output "data_volume_id" {
  value = aws_ebs_volume.data.id
}

output "availability_zone" {
  value = var.availability_zone
}
