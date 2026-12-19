# Lifecycle controller (apply) permissions.
#
# Allows the services ForumKit's modules manage, restricted to eu-central-1,
# with IAM limited to forumkit-<env>-* roles. Explicit denies cover long-lived
# credentials, persistent-data destruction, and changes to the bootstrap
# itself. Persistent-data destruction requires a separate reviewed proposal
# and a different principal; it is intentionally impossible with this role.

locals {
  managed_services = [
    "application-autoscaling", "autoscaling", "ec2", "ecr", "ecs",
    "elasticloadbalancing", "events", "kms", "lambda", "logs", "rds",
    "route53", "s3", "secretsmanager", "servicediscovery", "sqs", "ssm",
  ]
}

data "aws_iam_policy_document" "apply" {
  statement {
    sid       = "ManagedServices"
    actions   = [for s in local.managed_services : "${s}:*"]
    resources = ["*"]
  }

  statement {
    sid = "ScopedIam"
    actions = [
      "iam:GetRole", "iam:CreateRole", "iam:DeleteRole", "iam:UpdateRole",
      "iam:UpdateAssumeRolePolicy", "iam:TagRole", "iam:UntagRole",
      "iam:PutRolePolicy", "iam:GetRolePolicy", "iam:DeleteRolePolicy",
      "iam:ListRolePolicies", "iam:ListAttachedRolePolicies",
      "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:ListInstanceProfilesForRole",
      "iam:CreateInstanceProfile", "iam:DeleteInstanceProfile", "iam:GetInstanceProfile",
      "iam:AddRoleToInstanceProfile", "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile", "iam:PassRole",
    ]
    resources = [
      "${local.role_arn}/forumkit-${var.environment}-*",
      "arn:${local.partition}:iam::${local.account_id}:instance-profile/forumkit-${var.environment}-*",
    ]
  }

  statement {
    sid       = "ServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/*"]
  }

  statement {
    sid       = "ReadIdentity"
    actions   = ["sts:GetCallerIdentity", "iam:GetOpenIDConnectProvider", "iam:ListRoles"]
    resources = ["*"]
  }

  # ---- Lifecycle control objects
  statement {
    sid     = "WriteControlObjects"
    actions = ["s3:PutObject", "s3:DeleteObject"]
    resources = [
      "${aws_s3_bucket.state.arn}/${var.environment}/eu-central-1/*",
      "${aws_s3_bucket.state.arn}/environment-control/${var.environment}.json",
      "${aws_s3_bucket.state.arn}/locks/${var.environment}.json",
      "${aws_s3_bucket.state.arn}/operations/${var.environment}/*",
      "${aws_s3_bucket.state.arn}/plans/${var.environment}/*",
      "${aws_s3_bucket.state.arn}/audit/${var.environment}/*",
    ]
  }

  # ---- Guard rails
  statement {
    sid         = "OnlyFrankfurt"
    effect      = "Deny"
    not_actions = ["iam:*", "sts:*", "route53:*", "support:*", "budgets:*", "ce:*"]
    resources   = ["*"]
    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestedRegion"
      values   = ["eu-central-1"]
    }
  }

  statement {
    sid    = "NoLongLivedCredentials"
    effect = "Deny"
    actions = [
      "iam:CreateUser", "iam:CreateAccessKey", "iam:CreateLoginProfile",
      "iam:UpdateLoginProfile", "iam:CreateServiceSpecificCredential",
      "iam:UploadSSHPublicKey", "ec2:CreateKeyPair", "ec2:ImportKeyPair",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "NoPersistentDataDestruction"
    effect = "Deny"
    actions = [
      "rds:DeleteDBCluster", "rds:DeleteDBClusterSnapshot", "rds:DeleteDBSnapshot",
      "s3:DeleteBucket", "s3:DeleteObjectVersion", "s3:PutBucketVersioning",
      "kms:ScheduleKeyDeletion", "kms:DisableKey",
      "sqs:DeleteQueue", "sqs:PurgeQueue",
      "ecr:DeleteRepository", "ecr:BatchDeleteImage",
      "ec2:DeleteVolume", "ec2:DeleteSnapshot",
      "secretsmanager:DeleteSecret",
      "logs:DeleteLogGroup",
      "route53:DeleteHostedZone",
      "ec2:DeleteVpc", "ec2:DeleteSubnet",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Lifecycle"
      values   = ["persistent", "bootstrap"]
    }
  }

  # Actions that cannot be conditioned on resource tags are denied by name
  # pattern for this environment's persistent buckets and the state bucket.
  statement {
    sid     = "NoBucketDestruction"
    effect  = "Deny"
    actions = ["s3:DeleteBucket", "s3:DeleteBucketPolicy", "s3:PutBucketVersioning", "s3:DeleteObjectVersion"]
    resources = [
      "arn:${local.partition}:s3:::forumkit-${var.environment}-*",
      "arn:${local.partition}:s3:::forumkit-${var.environment}-*/*",
    ]
  }

  # Disabling Aurora deletion protection is rejected by the plan policy
  # check (scripts/cloud/src/policy.ts) because the RDS condition keys for it
  # were not verified for this milestone.

  statement {
    sid    = "NoBootstrapChanges"
    effect = "Deny"
    actions = [
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy",
      "iam:DeleteRole", "iam:DeleteRolePolicy", "iam:DetachRolePolicy",
    ]
    resources = [for r in values(local.roles) : "${local.role_arn}/${r}"]
  }

  statement {
    sid       = "NoApprovalWrites"
    effect    = "Deny"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.state.arn}/approvals/*"]
  }
}

resource "aws_iam_policy" "apply" {
  name   = "forumkit-${var.environment}-apply"
  policy = data.aws_iam_policy_document.apply.json
}

resource "aws_iam_role_policy_attachment" "apply" {
  role       = aws_iam_role.this["apply"].name
  policy_arn = aws_iam_policy.apply.arn
}
