# Runtime Lambda adapters for Solver and Mailer.
#
# A function is created only when a built, versioned artifact is supplied.
# Solver and Mailer Lambda adapters are not implemented yet, so the default
# is no function at all: this module never publishes a placeholder that
# pretends to work. Functions run outside the VPC because they need no
# private database access.
#
# Deployment gate: the artifact object version and SHA-256 must be supplied
# together, and the event source mapping is enabled only while the selected
# mode enables jobs. Concurrency is bounded on both the function and the
# event source mapping.

locals {
  enabled_workers = { for k, a in var.artifacts : k => a if a != null }
}

resource "aws_lambda_function" "worker" {
  for_each = local.enabled_workers

  function_name = "forumkit-${var.environment}-${each.key}"
  role          = var.worker_role_arns[each.key]
  architectures = ["arm64"]
  runtime       = each.value.runtime
  handler       = each.value.handler

  s3_bucket         = var.artifacts_bucket_name
  s3_key            = each.value.s3_key
  s3_object_version = each.value.s3_object_version
  source_code_hash  = each.value.sha256_base64

  memory_size                    = each.value.memory_mb
  timeout                        = each.value.timeout_seconds
  reserved_concurrent_executions = each.value.max_concurrency
  kms_key_arn                    = var.kms_key_arn

  logging_config {
    log_format = "JSON"
    log_group  = var.log_group_names[each.key]
  }

  environment {
    variables = {
      APP_ENV             = var.environment == "prod" ? "production" : "development"
      FORUMKIT_JOB_BUCKET = var.job_data_bucket_name
      FORUMKIT_RESULTS_Q  = var.queue_urls["results"]
    }
  }
}

resource "aws_lambda_event_source_mapping" "worker" {
  for_each = local.enabled_workers

  function_name    = aws_lambda_function.worker[each.key].arn
  event_source_arn = var.queue_arns[each.key == "solver" ? "solver" : "mail"]
  enabled          = var.consumers_enabled
  batch_size       = 1

  function_response_types = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = max(2, each.value.max_concurrency)
  }
}
