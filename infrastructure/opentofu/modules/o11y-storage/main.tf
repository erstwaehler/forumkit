# Persistent observability storage: KMS key, versioned Loki/Tempo/backup
# buckets, and the encrypted data volume for the observability host.
#
# Interface for FK-003C (monitoring owns the software, retention controller,
# backup manifests, and restore). This module only provides storage with the
# guarantees ADR 0012 requires:
#   - Loki and Tempo buckets are versioned and have NO S3 Lifecycle
#     expiration; only the lock-holding retention controller role may
#     permanently delete object versions.
#   - The backup (archive) bucket is versioned and private. FK-003C writes
#     forumkit-o11y/<env>/{manifests,assets,objects}/ (lifecycle contract v1).
#   - Two secret containers without values: the OTLP ingest token (shared
#     with applications) and the host secret (Grafana admin password and the
#     Collector TLS key pair as one JSON document).
#   - The data volume carries ForumKitO11yState=empty until the FK-003C host
#     bootstrap changes it to `initialized` before the first write. The cloud
#     controller's dead-mode no-data skip requires that tag to still be empty.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  name       = "forumkit-${var.environment}-o11y"
  account_id = data.aws_caller_identity.current.account_id
  buckets    = toset(["loki", "tempo", "backups"])
}

data "aws_iam_policy_document" "kms" {
  statement {
    sid       = "AccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${local.account_id}:root"]
    }
  }
}

resource "aws_kms_key" "o11y" {
  description             = "ForumKit ${var.environment} observability archives and volumes"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.kms.json

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "o11y" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.o11y.key_id
}

resource "aws_s3_bucket" "this" {
  for_each = local.buckets

  bucket        = "${local.name}-${each.key}-${local.account_id}"
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each = aws_s3_bucket.this

  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.o11y.arn
    }
    bucket_key_enabled = true
  }
}

# Only incomplete multipart uploads are cleaned automatically. Version
# expiry is the retention controller's job because it must honor manifests.
resource "aws_s3_bucket_lifecycle_configuration" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }

  depends_on = [aws_s3_bucket_versioning.this]
}

data "aws_iam_policy_document" "bucket" {
  for_each = aws_s3_bucket.this

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value.arn, "${each.value.arn}/*"]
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
    actions   = ["s3:*"]
    resources = [each.value.arn, "${each.value.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "aws:PrincipalAccount"
      values   = [local.account_id]
    }
  }

  # Permanent version deletion and lifecycle/versioning changes are reserved
  # for the retention controller and the deployment role.
  statement {
    sid    = "ReserveVersionDeletion"
    effect = "Deny"
    actions = [
      "s3:DeleteObjectVersion",
      "s3:PutLifecycleConfiguration",
      "s3:PutBucketVersioning",
    ]
    resources = [each.value.arn, "${each.value.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values   = var.version_admin_principal_arns
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = aws_s3_bucket.this

  bucket = each.value.id
  policy = data.aws_iam_policy_document.bucket[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.this]
}

resource "aws_ebs_volume" "data" {
  availability_zone = var.availability_zone
  size              = var.data_volume_gb
  type              = "gp3"
  encrypted         = true
  kms_key_id        = aws_kms_key.o11y.arn

  tags = {
    Name              = "${local.name}-data"
    ForumKitO11yState = "empty"
  }

  lifecycle {
    prevent_destroy = true
    # FK-003C's host bootstrap sets ForumKitO11yState=initialized.
    ignore_changes = [tags["ForumKitO11yState"]]
  }
}

# Secret containers only. No secret version is managed here, so no value
# reaches state or plans; FK-003C's provisioning procedure writes them.
resource "aws_secretsmanager_secret" "o11y" {
  for_each = {
    ingest = "OTLP ingest bearer token (plain string). Read by the host and by application task execution roles."
    host   = "JSON {grafana_admin_password, ingest_tls_cert_pem, ingest_tls_key_pem}. Read by the observability host only."
  }

  name                    = "forumkit/${var.environment}/o11y/${each.key}"
  description             = "ForumKit ${var.environment} observability: ${each.value} Value provisioned out of band."
  kms_key_id              = aws_kms_key.o11y.arn
  recovery_window_in_days = 30
}
