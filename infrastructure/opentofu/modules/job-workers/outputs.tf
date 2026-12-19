output "function_arns" {
  value = { for k, f in aws_lambda_function.worker : k => f.arn }
}

output "event_source_mapping_ids" {
  value = { for k, m in aws_lambda_event_source_mapping.worker : k => m.uuid }
}
