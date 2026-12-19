# ECS task definitions and services for Web (TanStack/Bun), Identity (Better
# Auth/Bun), and Core (Rust/Tonic), plus the mode-specific public entry.
#
# slim: one public Graviton host. Services use `bridge` networking so they
#   egress through the host's public IPv4 (awsvpc task ENIs on EC2 never get a
#   public IP). Traefik runs in `host` network mode and is the only listener
#   on 80/443. All services share the host security group, so isolation on the
#   host relies on application mTLS and database roles (documented limitation).
# live: private app subnets in two AZs. Services use `awsvpc` with per-service
#   security groups; the ALB is the only public entry.
# dead: no task definitions, services, Traefik, or ALB.
#
# Service discovery uses ECS Service Connect with a Cloud Map HTTP namespace
# in both modes. Core gRPC is never published to a public listener.

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  name    = "forumkit-${var.environment}"
  running = var.mode != "dead"
  slim    = var.mode == "slim"
  live    = var.mode == "live"

  network_mode = local.live ? "awsvpc" : "bridge"

  services = local.running ? toset(["web", "identity", "core"]) : toset([])

  desired_count = {
    for s in ["web", "identity", "core"] : s => (
      local.live ? var.live_scaling[s].min : local.slim ? 1 : 0
    )
  }

  image = { for k, v in var.images : k => "${v.repository}@${v.digest}" }

  # Files materialized from secret references by the init container. The
  # services read PEM paths, so values are written to a task-scoped volume.
  tls_dir = "/run/forumkit"

  collector_env = var.collector_endpoint == null ? [] : [
    { name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = var.collector_endpoint },
  ]

  required_secrets = {
    web      = ["grpc_ca_cert", "web_client_cert", "web_client_key"]
    identity = ["identity_database_url", "better_auth_secret"]
    core     = ["core_database_url", "grpc_ca_cert", "core_server_cert", "core_server_key"]
  }

  missing_secrets = local.running ? flatten([
    for s, names in local.required_secrets : [
      for n in names : "${s}:${n}" if lookup(var.secret_arns, n, null) == null
    ]
  ]) : []

  required_images = local.running ? concat(["web", "identity", "core"], local.slim && var.ingress_enabled ? ["traefik"] : []) : []
  missing_images  = [for i in local.required_images : i if !contains(keys(var.images), i)]

  public_url = var.public_hostname == null ? "" : "https://${var.public_hostname}"
}

# Guard rails evaluated at plan time. They fail the plan instead of creating a
# partially configured service.
resource "terraform_data" "guards" {
  input = var.mode

  lifecycle {
    precondition {
      condition     = length(local.missing_images) == 0
      error_message = "Mode ${var.mode} requires image digests for: ${join(", ", local.missing_images)}."
    }
    precondition {
      condition     = length(local.missing_secrets) == 0
      error_message = "Mode ${var.mode} requires secret references for: ${join(", ", local.missing_secrets)}."
    }
    precondition {
      condition     = !local.running || var.database_ca_bundle_parameter_arn != null
      error_message = "Running modes require database_ca_bundle_parameter_arn for verified database TLS."
    }
    precondition {
      condition     = !(var.ingress_enabled && local.running) || var.public_hostname != null
      error_message = "Public ingress requires public_hostname."
    }
    precondition {
      condition     = !(var.ingress_enabled && local.live) || var.acm_certificate_arn != null
      error_message = "Live ingress requires an ACM certificate ARN."
    }
    precondition {
      condition     = !(var.mode == "dead" && var.ingress_enabled)
      error_message = "dead mode cannot enable ingress."
    }
    precondition {
      condition     = !local.running || length(var.capacity_providers) > 0
      error_message = "Running modes require at least one capacity provider."
    }
  }
}
