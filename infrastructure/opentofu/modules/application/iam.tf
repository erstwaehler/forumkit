# Explicit execution and task roles. Execution roles can pull only this
# environment's repositories, write only their own log group, and read only
# the referenced secrets. Task roles grant the minimum runtime API access.

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:ecs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:*"]
    }
  }
}

locals {
  role_services = local.running ? toset(concat(["web", "identity", "core"], local.slim && var.ingress_enabled ? ["traefik"] : [])) : toset([])

  service_secret_arns = {
    for s, names in merge(local.required_secrets, { traefik = [] }) : s => compact([
      for n in names : lookup(var.secret_arns, n, null)
    ])
  }
}

resource "aws_iam_role" "execution" {
  for_each = local.role_services

  name                 = "${local.name}-${each.key}-execution"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "execution" {
  for_each = local.role_services

  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = contains(keys(var.ecr_repository_arns), each.key) ? [1] : []
    content {
      sid       = "PullOwnRepository"
      actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
      resources = [var.ecr_repository_arns[each.key]]
    }
  }

  statement {
    sid       = "WriteOwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:${var.log_group_names[each.key]}:*"]
  }

  dynamic "statement" {
    for_each = length(local.service_secret_arns[each.key]) > 0 ? [1] : []
    content {
      sid       = "ReadReferencedSecrets"
      actions   = ["secretsmanager:GetSecretValue", "ssm:GetParameters"]
      resources = local.service_secret_arns[each.key]
    }
  }

  dynamic "statement" {
    for_each = var.database_ca_bundle_parameter_arn != null && contains(["identity", "core"], each.key) ? [1] : []
    content {
      sid       = "ReadDatabaseCaBundle"
      actions   = ["ssm:GetParameters"]
      resources = [var.database_ca_bundle_parameter_arn]
    }
  }

  statement {
    sid       = "DecryptEnvironmentKey"
    actions   = ["kms:Decrypt"]
    resources = [var.kms_key_arn]
  }
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.role_services

  name   = "execution"
  role   = aws_iam_role.execution[each.key].id
  policy = data.aws_iam_policy_document.execution[each.key].json
}

resource "aws_iam_role" "task" {
  for_each = local.role_services

  name                 = "${local.name}-${each.key}-task"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_assume.json
  max_session_duration = 3600
}

# Core enqueues Solver/Mail jobs, consumes results, and reads/writes only the
# job-data prefixes it owns.
data "aws_iam_policy_document" "core_task" {
  count = local.running ? 1 : 0

  statement {
    sid       = "EnqueueJobs"
    actions   = ["sqs:SendMessage"]
    resources = [var.queue_arns["solver"], var.queue_arns["mail"]]
  }

  statement {
    sid       = "ConsumeResults"
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
    resources = [var.queue_arns["results"]]
  }

  statement {
    sid     = "WriteJobInputs"
    actions = ["s3:PutObject"]
    resources = [
      "${var.job_data_bucket_arn}/solver/input/*",
      "${var.job_data_bucket_arn}/mail/input/*",
    ]
  }

  statement {
    sid     = "ReadJobOutputs"
    actions = ["s3:GetObject"]
    resources = [
      "${var.job_data_bucket_arn}/solver/output/*",
      "${var.job_data_bucket_arn}/results/*",
    ]
  }

  statement {
    sid       = "UseEnvironmentKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.kms_key_arn]
  }
}

resource "aws_iam_role_policy" "core_task" {
  count = local.running ? 1 : 0

  name   = "core"
  role   = aws_iam_role.task["core"].id
  policy = data.aws_iam_policy_document.core_task[0].json
}

# Traefik's ECS provider needs read-only discovery of this cluster's tasks.
data "aws_iam_policy_document" "traefik_task" {
  count = contains(local.role_services, "traefik") ? 1 : 0

  statement {
    sid       = "DiscoverClusterTasks"
    actions   = ["ecs:ListTasks", "ecs:DescribeTasks", "ecs:DescribeContainerInstances"]
    resources = ["*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.cluster_arn]
    }
  }

  statement {
    sid = "DescribeCluster"
    # These read-only actions do not support the ecs:cluster condition key.
    actions   = ["ecs:ListClusters", "ecs:DescribeClusters", "ecs:DescribeTaskDefinition", "ec2:DescribeInstances"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "traefik_task" {
  count = contains(local.role_services, "traefik") ? 1 : 0

  name   = "traefik-discovery"
  role   = aws_iam_role.task["traefik"].id
  policy = data.aws_iam_policy_document.traefik_task[0].json
}
