# Persistent job queues and worker roles.
#
# Queues: solver (Core -> Solver), mail (Core -> Mailer), results (workers ->
# Core). Each has a dead-letter queue with shorter retention, KMS encryption,
# TLS-only access, and a bounded redrive count. Worker Lambda functions are
# runtime artifacts created by `job-workers` only when a built artifact exists.
#
# Message contract (see docs/jobs.md): messages carry an idempotency key, job
# type, schema version, and an S3 object reference under the job-data bucket.
# They never carry names, email addresses, credentials, or free-form text.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  name = "forumkit-${var.environment}"

  queues = {
    solver = {
      visibility_timeout = var.solver_visibility_timeout_seconds
      consumer           = "solver"
    }
    mail = {
      visibility_timeout = var.mail_visibility_timeout_seconds
      consumer           = "mailer"
    }
    results = {
      visibility_timeout = 60
      consumer           = "core"
    }
  }

  workers = {
    solver = {
      receive_queue = "solver"
      input_prefix  = "solver/input/"
      output_prefix = "solver/output/"
    }
    mailer = {
      receive_queue = "mail"
      input_prefix  = "mail/input/"
      output_prefix = "results/"
    }
  }
}

resource "aws_sqs_queue" "dlq" {
  for_each = local.queues

  name                              = "${local.name}-${each.key}-dlq"
  message_retention_seconds         = var.dlq_retention_seconds
  kms_master_key_id                 = var.kms_key_arn
  kms_data_key_reuse_period_seconds = 3600
}

resource "aws_sqs_queue" "this" {
  for_each = local.queues

  name                              = "${local.name}-${each.key}"
  message_retention_seconds         = var.queue_retention_seconds
  visibility_timeout_seconds        = each.value.visibility_timeout
  receive_wait_time_seconds         = 20
  max_message_size                  = 65536
  kms_master_key_id                 = var.kms_key_arn
  kms_data_key_reuse_period_seconds = 3600

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq[each.key].arn
    maxReceiveCount     = var.max_receive_count
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "dlq" {
  for_each = local.queues

  queue_url = aws_sqs_queue.dlq[each.key].id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.this[each.key].arn]
  })
}

data "aws_iam_policy_document" "queue" {
  for_each = merge(
    { for k, q in aws_sqs_queue.this : k => q.arn },
    { for k, q in aws_sqs_queue.dlq : "${k}-dlq" => q.arn },
  )

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["sqs:*"]
    resources = [each.value]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid       = "DenyOtherAccounts"
    effect    = "Deny"
    actions   = ["sqs:*"]
    resources = [each.value]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "aws:PrincipalAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_sqs_queue_policy" "this" {
  for_each = merge(
    { for k, q in aws_sqs_queue.this : k => q.id },
    { for k, q in aws_sqs_queue.dlq : "${k}-dlq" => q.id },
  )

  queue_url = each.value
  policy    = data.aws_iam_policy_document.queue[each.key].json
}

# ---------------------------------------------------------------- Worker roles

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "worker" {
  for_each = local.workers

  name                 = "${local.name}-${each.key}-worker"
  assume_role_policy   = data.aws_iam_policy_document.lambda_assume.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "worker" {
  for_each = local.workers

  statement {
    sid = "ConsumeOwnQueue"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.this[each.value.receive_queue].arn]
  }

  statement {
    sid       = "PublishResults"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.this["results"].arn]
  }

  statement {
    sid       = "ReadOwnInput"
    actions   = ["s3:GetObject"]
    resources = ["${var.job_data_bucket_arn}/${each.value.input_prefix}*"]
  }

  statement {
    sid       = "WriteOwnOutput"
    actions   = ["s3:PutObject"]
    resources = ["${var.job_data_bucket_arn}/${each.value.output_prefix}*"]
  }

  statement {
    sid       = "UseEnvironmentKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.kms_key_arn]
  }

  statement {
    sid = "WriteOwnLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${var.log_group_arns[each.key]}:*"]
  }

  dynamic "statement" {
    for_each = each.key == "mailer" && length(var.ses_identity_arns) > 0 ? [1] : []
    content {
      sid       = "SendThroughApprovedIdentity"
      actions   = ["ses:SendEmail", "ses:SendRawEmail"]
      resources = var.ses_identity_arns
    }
  }
}

resource "aws_iam_role_policy" "worker" {
  for_each = local.workers

  name   = "worker"
  role   = aws_iam_role.worker[each.key].id
  policy = data.aws_iam_policy_document.worker[each.key].json
}
