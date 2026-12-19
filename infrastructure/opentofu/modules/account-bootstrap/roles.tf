# Short-lived deployment roles. No IAM users or access keys are created.
#
#   plan     read-only refresh/plan and cloud-status; may take state locks.
#   apply    the lifecycle controller; mutates resources in this account.
#   approver writes production approval records bound to a plan digest.
#
# GitHub Actions assumes them through OIDC. Production apply/approver trust
# only the protected GitHub environments (`production`,
# `production-approval`), whose required reviewers are the protected
# approval. Optional operator principals (IAM Identity Center roles) may
# assume development roles; production apply never trusts them.

resource "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_oidc_provider ? 1 : 0

  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

locals {
  github_provider_arn = (
    var.create_github_oidc_provider
    ? aws_iam_openid_connect_provider.github[0].arn
    : "arn:${local.partition}:iam::${local.account_id}:oidc-provider/token.actions.githubusercontent.com"
  )

  github_subjects = {
    plan     = ["repo:${var.github_repository}:environment:${local.github_env}-plan"]
    apply    = ["repo:${var.github_repository}:environment:${local.github_env}"]
    approver = ["repo:${var.github_repository}:environment:${local.github_env}-approval"]
  }

  operator_trusted = {
    plan     = var.operator_principal_arns
    apply    = var.environment == "dev" ? var.operator_principal_arns : []
    approver = var.environment == "dev" ? var.operator_principal_arns : var.approver_principal_arns
  }
}

data "aws_iam_policy_document" "trust" {
  for_each = local.roles

  statement {
    sid     = "GitHubEnvironment"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.github_subjects[each.key]
    }
  }

  dynamic "statement" {
    for_each = length(local.operator_trusted[each.key]) > 0 ? [1] : []
    content {
      sid     = "ShortLivedOperators"
      actions = ["sts:AssumeRole", "sts:SetSourceIdentity"]
      principals {
        type        = "AWS"
        identifiers = local.operator_trusted[each.key]
      }
      # Session names and source identity make every action attributable.
      condition {
        test     = "StringLike"
        variable = "sts:SourceIdentity"
        values   = ["*"]
      }
    }
  }
}

resource "aws_iam_role" "this" {
  for_each = local.roles

  name                 = each.value
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  max_session_duration = 3600

  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------- Shared state access

data "aws_iam_policy_document" "state_access" {
  statement {
    sid       = "ListStateBucket"
    actions   = ["s3:ListBucket", "s3:ListBucketVersions", "s3:GetBucketVersioning"]
    resources = [aws_s3_bucket.state.arn]
  }

  statement {
    sid       = "ReadEnvironmentObjects"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.state.arn}/*"]
  }

  # Lock files for OpenTofu's native S3 locking.
  statement {
    sid       = "StateLockFiles"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.state.arn}/${var.environment}/eu-central-1/*.tflock"]
  }

  statement {
    sid       = "UseStateKey"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.state.arn]
  }
}

resource "aws_iam_role_policy" "state_access" {
  for_each = local.roles

  name   = "state-access"
  role   = aws_iam_role.this[each.key].id
  policy = data.aws_iam_policy_document.state_access.json
}

# ---------------------------------------------------------------- plan

data "aws_iam_policy_document" "plan_guard" {
  # ReadOnlyAccess can read object data and parameters. Deny everything that
  # could expose application data or secret values to a planner.
  statement {
    sid    = "NoApplicationData"
    effect = "Deny"
    actions = [
      "s3:GetObject", "s3:GetObjectVersion",
    ]
    not_resources = ["${aws_s3_bucket.state.arn}/*"]
  }

  statement {
    sid    = "NoSecretValues"
    effect = "Deny"
    actions = [
      "secretsmanager:GetSecretValue",
      "sqs:ReceiveMessage",
      "logs:GetLogEvents",
      "logs:FilterLogEvents",
      "logs:StartQuery",
      "rds-data:*",
      "rds-db:connect",
      "kms:Decrypt",
    ]
    not_resources = [aws_kms_key.state.arn]
  }

  statement {
    sid     = "OnlyInterfaceParameters"
    effect  = "Deny"
    actions = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    not_resources = [
      "arn:${local.partition}:ssm:eu-central-1:${local.account_id}:parameter/forumkit/${var.environment}/interfaces/*",
      "arn:${local.partition}:ssm:eu-central-1::parameter/aws/service/*",
    ]
  }
}

resource "aws_iam_role_policy_attachment" "plan_readonly" {
  role       = aws_iam_role.this["plan"].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/ReadOnlyAccess"
}

resource "aws_iam_role_policy" "plan_guard" {
  name   = "deny-data-access"
  role   = aws_iam_role.this["plan"].id
  policy = data.aws_iam_policy_document.plan_guard.json
}

# ---------------------------------------------------------------- approver

data "aws_iam_policy_document" "approver" {
  statement {
    sid       = "WriteApprovalRecords"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.state.arn}/approvals/${var.environment}/*"]
  }

  statement {
    sid       = "EncryptApprovalRecords"
    actions   = ["kms:GenerateDataKey", "kms:Encrypt"]
    resources = [aws_kms_key.state.arn]
  }
}

resource "aws_iam_role_policy" "approver" {
  name   = "approve"
  role   = aws_iam_role.this["approver"].id
  policy = data.aws_iam_policy_document.approver.json
}
