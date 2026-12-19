output "prefix" {
  value = local.prefix
}

output "parameter_names" {
  value = [for p in aws_ssm_parameter.this : p.name]
}
