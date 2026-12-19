# Private Aurora Serverless v2 PostgreSQL cluster.
#
# This module creates the cluster only. Service databases, roles, grants, and
# migrations are a separate, explicitly approved initialization step (see
# docs/database-initialization.md). No password is generated into state:
# the master password is managed by RDS in Secrets Manager, and per-service
# connection secrets are empty containers whose values are provisioned out of
# band.

locals {
  name = "forumkit-${var.environment}"

  # Aurora PostgreSQL versions that support a 0 ACU minimum (auto-pause), per
  # the AWS Aurora User Guide checked 2026-12-17: 16.3+, 15.7+, 14.12+, 13.15+.
  # Newer majors are assumed eligible only after the preflight confirms it with
  # DescribeDBEngineVersions (scripts/cloud verifies ServerlessV2FeaturesSupport).
  version_parts = split(".", var.engine_version)
  major         = tonumber(local.version_parts[0])
  minor         = tonumber(local.version_parts[1])
  min_minor_for_pause = {
    13 = 15
    14 = 12
    15 = 7
    16 = 3
  }
  auto_pause_eligible = (
    local.major > 16 ||
    (contains(keys(local.min_minor_for_pause), tostring(local.major)) &&
    local.minor >= lookup(local.min_minor_for_pause, tostring(local.major), 999))
  )
}

resource "aws_db_subnet_group" "this" {
  name        = local.name
  description = "ForumKit ${var.environment} private data subnets"
  subnet_ids  = var.data_subnet_ids
}

resource "aws_rds_cluster_parameter_group" "this" {
  name        = "${local.name}-aurora-pg${local.major}"
  family      = "aurora-postgresql${local.major}"
  description = "ForumKit ${var.environment} cluster parameters"

  # Reject any non-TLS client connection. Applications must also verify the
  # server certificate (sslmode=verify-full with the RDS CA bundle).
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  # Logical replication keeps the writer awake and prevents auto-pause.
  parameter {
    name         = "rds.logical_replication"
    value        = "0"
    apply_method = "pending-reboot"
  }

  # Never log statement text or bind parameters; they can contain participant data.
  parameter {
    name  = "log_statement"
    value = "none"
  }

  parameter {
    name  = "log_min_duration_statement"
    value = "-1"
  }
}

resource "aws_rds_cluster" "this" {
  cluster_identifier = local.name
  engine             = "aurora-postgresql"
  engine_mode        = "provisioned"
  engine_version     = var.engine_version

  database_name                   = "postgres"
  master_username                 = "forumkit_admin"
  manage_master_user_password     = true
  master_user_secret_kms_key_id   = var.kms_key_arn
  db_subnet_group_name            = aws_db_subnet_group.this.name
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.this.name
  vpc_security_group_ids          = [var.security_group_id]
  port                            = 5432

  storage_encrypted = true
  kms_key_id        = var.kms_key_arn
  storage_type      = var.storage_type

  backup_retention_period      = var.backup_retention_days
  preferred_backup_window      = "01:00-02:00"
  preferred_maintenance_window = "sun:02:30-sun:03:30"
  copy_tags_to_snapshot        = true
  deletion_protection          = true
  skip_final_snapshot          = false
  final_snapshot_identifier    = "${local.name}-final"

  iam_database_authentication_enabled = var.iam_database_authentication

  enabled_cloudwatch_logs_exports = ["postgresql"]

  serverlessv2_scaling_configuration {
    min_capacity             = var.min_capacity
    max_capacity             = var.max_capacity
    seconds_until_auto_pause = var.min_capacity == 0 ? var.seconds_until_auto_pause : null
  }

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.min_capacity > 0 || local.auto_pause_eligible
      error_message = "min_capacity = 0 requires an Aurora PostgreSQL version that supports auto-pause (16.3+, 15.7+, 14.12+, 13.15+, or a newer verified major)."
    }
  }
}

resource "aws_rds_cluster_instance" "writer" {
  identifier           = "${local.name}-writer"
  cluster_identifier   = aws_rds_cluster.this.id
  instance_class       = "db.serverless"
  engine               = aws_rds_cluster.this.engine
  engine_version       = aws_rds_cluster.this.engine_version
  db_subnet_group_name = aws_db_subnet_group.this.name
  publicly_accessible  = false
  promotion_tier       = 0

  auto_minor_version_upgrade   = true
  performance_insights_enabled = false
  monitoring_interval          = 0
}

# Optional reader for failover. Promotion tier 1 ties its capacity and pause
# state to the writer so it does not keep the cluster awake on its own.
resource "aws_rds_cluster_instance" "reader" {
  count = var.reader_count

  identifier           = "${local.name}-reader-${count.index}"
  cluster_identifier   = aws_rds_cluster.this.id
  instance_class       = "db.serverless"
  engine               = aws_rds_cluster.this.engine
  engine_version       = aws_rds_cluster.this.engine_version
  db_subnet_group_name = aws_db_subnet_group.this.name
  publicly_accessible  = false
  promotion_tier       = 1

  auto_minor_version_upgrade   = true
  performance_insights_enabled = false
  monitoring_interval          = 0
}

# Connection secret containers. OpenTofu creates the metadata only; no secret
# version is managed here, so no credential reaches state or plans. The
# initialization procedure writes JSON {"url": "..."} values.
resource "aws_secretsmanager_secret" "connection" {
  for_each = toset(["core-app", "core-migrator", "identity-app", "identity-migrator"])

  name                    = "forumkit/${var.environment}/database/${each.key}"
  description             = "ForumKit ${var.environment} ${each.key} PostgreSQL connection. Value provisioned out of band."
  kms_key_id              = var.kms_key_arn
  recovery_window_in_days = 30
}
