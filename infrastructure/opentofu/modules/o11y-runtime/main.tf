# Observability host infrastructure (FK-003A side of the FK-003C interface).
#
# This module provides the private EC2 host, its instance role, security
# group, data-volume attachment, and the private Collector DNS name. It does
# NOT install or configure the Collector, Prometheus, Loki, Tempo, Grafana,
# or Alertmanager: FK-003C supplies that through `host_user_data_base64` and
# its own runtime scripts.
#
# host_state:
#   absent  - no instance (never-used development stack, or after removal).
#   stopped - instance exists and is stopped (frozen). Data volume attached.
#   running - instance running. Refused while the desired cloud mode is dead.
#
# Endpoint contract (unchanged from ADR 0012): applications send OTLP to
# collector.<private zone> on 4317 (gRPC) or 4318 (HTTP) from the named
# application security groups only. The Collector alone may scrape Core's
# private /metrics listener. Nothing here has a public IP or listener.

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  name    = "forumkit-${var.environment}-o11y"
  exists  = var.host_state != "absent"
  otlp    = { grpc = 4317, http = 4318 }
  app_sgs = var.application_security_group_ids

  archive_prefix = "forumkit-o11y/${var.environment}"
}

resource "terraform_data" "guards" {
  input = var.host_state

  lifecycle {
    precondition {
      condition     = !(var.host_state == "running" && var.cloud_mode == "dead")
      error_message = "The observability host cannot run while the desired cloud mode is dead."
    }
    precondition {
      condition     = var.availability_zone != var.primary_app_availability_zone
      error_message = "The observability host must be in a different AZ from the primary application host."
    }
  }
}

resource "aws_security_group" "collector" {
  name        = "${local.name}-host"
  description = "Observability host. OTLP from named application groups only."
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "otlp" {
  for_each = {
    for pair in setproduct(keys(local.app_sgs), keys(local.otlp)) :
    "${pair[0]}-${pair[1]}" => { sg = local.app_sgs[pair[0]], port = local.otlp[pair[1]] }
  }

  security_group_id            = aws_security_group.collector.id
  referenced_security_group_id = each.value.sg
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
  description                  = "OTLP from ${each.key}"
}

resource "aws_vpc_security_group_egress_rule" "app_to_otlp" {
  for_each = {
    for pair in setproduct(keys(local.app_sgs), keys(local.otlp)) :
    "${pair[0]}-${pair[1]}" => { sg = local.app_sgs[pair[0]], port = local.otlp[pair[1]] }
  }

  security_group_id            = each.value.sg
  referenced_security_group_id = aws_security_group.collector.id
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
  description                  = "OTLP to the Collector"
}

# The Collector's Prometheus receiver scrapes Core /metrics. Core's HTTP
# listener also serves /livez and /readyz, so only the Collector gets this.
resource "aws_vpc_security_group_ingress_rule" "core_metrics" {
  for_each = var.core_metrics_security_group_ids

  security_group_id            = each.value
  referenced_security_group_id = aws_security_group.collector.id
  ip_protocol                  = "tcp"
  from_port                    = var.core_metrics_port
  to_port                      = var.core_metrics_port
  description                  = "Core metrics scrape from the Collector only"
}

resource "aws_vpc_security_group_egress_rule" "collector_to_core_metrics" {
  for_each = var.core_metrics_security_group_ids

  security_group_id            = aws_security_group.collector.id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = var.core_metrics_port
  to_port                      = var.core_metrics_port
  description                  = "Collector scrape of Core metrics (${each.key})"
}

resource "aws_vpc_security_group_egress_rule" "collector_https" {
  security_group_id = aws_security_group.collector.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "HTTPS to S3, SSM, ECR, and KMS"
}

# ---------------------------------------------------------------- IAM

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "host" {
  name                 = "${local.name}-host"
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.host.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "host" {
  statement {
    sid = "ReadWriteTelemetryStores"
    actions = [
      "s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject",
      "s3:ListBucket", "s3:ListBucketVersions",
    ]
    resources = flatten([
      for k in ["loki", "tempo"] : [var.bucket_arns[k], "${var.bucket_arns[k]}/*"]
    ])
  }

  # Archive: write new objects and read back under this environment's prefix
  # only. No delete permission; the retention controller is a separate role.
  statement {
    sid       = "ArchiveWriteAndReadBack"
    actions   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:AbortMultipartUpload"]
    resources = ["${var.bucket_arns["backups"]}/${local.archive_prefix}/*"]
  }

  statement {
    sid       = "ArchiveList"
    actions   = ["s3:ListBucket", "s3:ListBucketVersions", "s3:ListBucketMultipartUploads"]
    resources = [var.bucket_arns["backups"]]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${local.archive_prefix}/*"]
    }
  }

  statement {
    sid       = "ArchiveNoDelete"
    effect    = "Deny"
    actions   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
    resources = ["${var.bucket_arns["backups"]}/*"]
  }

  # Lifecycle contract v1: start-guard reads the desired mode; a nested
  # operation validates the Cloud owner handle against the lock record. The
  # host never writes either object.
  statement {
    sid     = "ReadDesiredModeAndLock"
    actions = ["s3:GetObject"]
    resources = [
      "${var.control_bucket_arn}/environment-control/${var.environment}.json",
      "${var.control_bucket_arn}/locks/${var.environment}.json",
    ]
  }

  statement {
    sid       = "DecryptControlObjectsViaS3"
    actions   = ["kms:Decrypt"]
    resources = ["arn:${data.aws_partition.current.partition}:kms:eu-central-1:${data.aws_caller_identity.current.account_id}:key/*"]
    # Identified by the bootstrap alias, so no key ARN has to be passed in.
    condition {
      test     = "ForAnyValue:StringEquals"
      variable = "kms:ResourceAliases"
      values   = ["alias/forumkit-${var.environment}-tfstate"]
    }
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.eu-central-1.amazonaws.com"]
    }
    # The state bucket uses an S3 Bucket Key, so the context is the bucket.
    condition {
      test     = "StringEquals"
      variable = "kms:EncryptionContext:aws:s3:arn"
      values   = [var.control_bucket_arn]
    }
  }

  statement {
    sid     = "ReadO11yInterfaceParameters"
    actions = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    resources = [
      "arn:${data.aws_partition.current.partition}:ssm:eu-central-1:${data.aws_caller_identity.current.account_id}:parameter/forumkit/${var.environment}/interfaces/o11y",
      "arn:${data.aws_partition.current.partition}:ssm:eu-central-1:${data.aws_caller_identity.current.account_id}:parameter/forumkit/${var.environment}/interfaces/o11y/*",
    ]
  }

  statement {
    sid       = "ReadHostSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(var.secret_arns)
  }

  # FK-003C marks the data volume before the first write; Cloud's no-data
  # skip depends on that tag. Only this key and value on this volume.
  statement {
    sid       = "MarkDataVolumeInitialized"
    actions   = ["ec2:CreateTags"]
    resources = ["arn:${data.aws_partition.current.partition}:ec2:eu-central-1:${data.aws_caller_identity.current.account_id}:volume/${var.data_volume_id}"]
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "aws:TagKeys"
      values   = ["ForumKitO11yState"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/ForumKitO11yState"
      values   = ["initialized"]
    }
  }

  statement {
    sid       = "UseObservabilityKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.kms_key_arn]
  }

  dynamic "statement" {
    for_each = length(var.ecr_repository_arns) > 0 ? [1] : []
    content {
      sid       = "PullObservabilityImages"
      actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
      resources = var.ecr_repository_arns
    }
  }

  dynamic "statement" {
    for_each = length(var.ecr_repository_arns) > 0 ? [1] : []
    content {
      sid       = "EcrAuth"
      actions   = ["ecr:GetAuthorizationToken"]
      resources = ["*"]
    }
  }
}

resource "aws_iam_role_policy" "host" {
  name   = "observability"
  role   = aws_iam_role.host.id
  policy = data.aws_iam_policy_document.host.json
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
}

# ---------------------------------------------------------------- Host

data "aws_ssm_parameter" "al2023" {
  count = local.exists && var.ami_id_override == null ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_instance" "host" {
  count = local.exists ? 1 : 0

  ami                                  = var.ami_id_override != null ? var.ami_id_override : data.aws_ssm_parameter.al2023[0].value
  instance_type                        = var.instance_type
  subnet_id                            = var.subnet_id
  vpc_security_group_ids               = [aws_security_group.collector.id]
  iam_instance_profile                 = aws_iam_instance_profile.host.name
  associate_public_ip_address          = false
  instance_initiated_shutdown_behavior = "stop"
  user_data_base64                     = var.host_user_data_base64
  user_data_replace_on_change          = false
  monitoring                           = false

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 20
    encrypted             = true
    kms_key_id            = var.kms_key_arn
    delete_on_termination = true
  }

  tags = { Name = "${local.name}-host" }

  lifecycle {
    ignore_changes = [ami]

    precondition {
      condition     = can(regex("^[a-z][0-9]+g[a-z]*\\.[a-z0-9]+$", var.instance_type))
      error_message = "The observability host must use a Graviton instance type."
    }
  }

  depends_on = [terraform_data.guards]
}

resource "aws_volume_attachment" "data" {
  count = local.exists ? 1 : 0

  device_name                    = "/dev/sdf"
  volume_id                      = var.data_volume_id
  instance_id                    = aws_instance.host[0].id
  stop_instance_before_detaching = true
}

resource "aws_ec2_instance_state" "host" {
  count = local.exists ? 1 : 0

  instance_id = aws_instance.host[0].id
  state       = var.host_state

  depends_on = [aws_volume_attachment.data]
}

resource "aws_route53_record" "collector" {
  count = local.exists ? 1 : 0

  zone_id = var.private_zone_id
  name    = "collector.${var.private_zone_name}"
  type    = "A"
  ttl     = 60
  records = [aws_instance.host[0].private_ip]
}
