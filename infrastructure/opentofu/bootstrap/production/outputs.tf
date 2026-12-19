output "state_bucket_name" {
  value = module.account.state_bucket_name
}

output "state_kms_key_arn" {
  value = module.account.state_kms_key_arn
}

output "role_arns" {
  value = module.account.role_arns
}
