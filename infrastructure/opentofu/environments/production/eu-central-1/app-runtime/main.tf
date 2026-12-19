# Application runtime: ECS capacity, services, ingress, runtime egress, and
# job workers. Reconciled to the selected mode by scripts/cloud. `dead`
# leaves only the free ECS cluster and Cloud Map namespace.

variable "mode" {
  description = "dead, slim, or live."
  type        = string
  validation {
    condition     = contains(["dead", "slim", "live"], var.mode)
    error_message = "mode must be dead, slim, or live."
  }
}

variable "ingress_enabled" {
  description = "Public ingress gate, opened only after services are healthy."
  type        = bool
  default     = false
}

variable "jobs_enabled" {
  description = "Enable queue consumers. live always enables them; slim only when a bounded job profile is requested."
  type        = bool
  default     = false
}

variable "o11y_egress" {
  description = "Create interface endpoints so the observability host can run without NAT (slim only)."
  type        = bool
  default     = false
}

variable "images" {
  description = "Image digests for web, identity, core, and traefik."
  type = map(object({
    repository = optional(string)
    digest     = string
  }))
  default = {}
}

variable "secret_arns" {
  description = "Secret references (ARNs only). See modules/application."
  type        = map(string)
  default     = {}
}

variable "database_ca_bundle_parameter_arn" {
  type    = string
  default = null
}

variable "public_hostname" {
  type    = string
  default = null
}

variable "acm_certificate_arn" {
  type    = string
  default = null
}

variable "identity_public_callback" {
  type    = bool
  default = false
}

variable "worker_artifacts" {
  description = "Built Solver/Mailer Lambda artifacts. Not implemented yet; keep null."
  type = map(object({
    s3_key            = string
    s3_object_version = string
    sha256_base64     = string
    runtime           = string
    handler           = string
    memory_mb         = number
    timeout_seconds   = number
    max_concurrency   = number
  }))
  default = {
    solver = null
    mailer = null
  }
}

data "aws_ssm_parameters_by_path" "app_persistent" {
  path            = "/forumkit/${local.environment}/interfaces/app-persistent"
  with_decryption = false
}

data "aws_ssm_parameters_by_path" "o11y_runtime" {
  path            = "/forumkit/${local.environment}/interfaces/o11y-runtime"
  with_decryption = false
}

locals {
  # The interface contract holds non-secret IDs only; values are marked
  # sensitive by the provider because SSM can hold secrets in general.
  p = {
    for i, n in nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.names) :
    element(split("/", n), length(split("/", n)) - 1) => nonsensitive(data.aws_ssm_parameters_by_path.app_persistent.values[i])
  }
  o = {
    for i, n in nonsensitive(data.aws_ssm_parameters_by_path.o11y_runtime.names) :
    element(split("/", n), length(split("/", n)) - 1) => nonsensitive(data.aws_ssm_parameters_by_path.o11y_runtime.values[i])
  }

  public_subnet_ids   = split(",", local.p["public-subnet-ids"])
  app_subnet_ids      = split(",", local.p["app-subnet-ids"])
  app_route_table_ids = split(",", local.p["app-route-table-ids"])

  sg = {
    app_host = local.p["sg-app-host"]
    web      = local.p["sg-web"]
    identity = local.p["sg-identity"]
    core     = local.p["sg-core"]
    database = local.p["sg-database"]
  }

  ports = {
    web_http      = tonumber(local.p["port-web-http"])
    identity_http = tonumber(local.p["port-identity-http"])
    core_grpc     = tonumber(local.p["port-core-grpc"])
    core_http     = tonumber(local.p["port-core-http"])
    postgres      = tonumber(local.p["port-postgres"])
  }

  pools = {
    dead = {}
    slim = {
      primary = {
        instance_types   = local.slim_pool.instance_types
        subnet_ids       = [local.public_subnet_ids[0]]
        public_ip        = true
        spot             = local.slim_pool.spot
        min_size         = 1
        max_size         = 1
        desired_capacity = 1
        root_volume_gb   = local.slim_pool.root_volume_gb
        default_weight   = 1
        default_base     = 1
      }
    }
    live = {
      baseline = {
        instance_types   = local.live_pool.instance_types
        subnet_ids       = local.app_subnet_ids
        public_ip        = false
        spot             = false
        min_size         = local.live_pool.min_size
        max_size         = local.live_pool.max_size
        desired_capacity = local.live_pool.min_size
        root_volume_gb   = local.live_pool.root_volume_gb
        default_weight   = 1
        default_base     = 1
      }
    }
  }[var.mode]

  egress_mode         = var.mode == "live" ? local.live_egress : "none"
  interface_endpoints = var.mode == "slim" && var.o11y_egress ? local.o11y_endpoints_without_nat : []

  images = {
    for k, v in var.images : k => {
      repository = coalesce(v.repository, lookup(local.p, "ecr-${k}-url", "unset"))
      digest     = v.digest
    }
  }

  log_groups = {
    for k in ["web", "identity", "core", "traefik", "solver", "mailer"] : k => local.p["log-group-${k}"]
  }
}

resource "terraform_data" "mode_guards" {
  input = var.mode

  lifecycle {
    precondition {
      condition     = !(var.o11y_egress && var.mode != "slim")
      error_message = "o11y_egress endpoints are only used in slim; live uses NAT and dead has no runtime."
    }
    precondition {
      condition     = !(var.jobs_enabled && var.mode == "dead")
      error_message = "dead mode cannot enable queue consumers."
    }
  }
}

resource "aws_service_discovery_http_namespace" "services" {
  name        = local.service_namespace
  description = "ForumKit ${local.environment} Service Connect namespace"
}

module "egress" {
  source = "../../../../modules/network-egress"

  environment         = local.environment
  egress_mode         = local.egress_mode
  vpc_id              = local.p["vpc-id"]
  public_subnet_ids   = local.public_subnet_ids
  app_route_table_ids = local.app_route_table_ids
  interface_endpoints = local.interface_endpoints
  endpoint_subnet_ids = [local.app_subnet_ids[1]]
  endpoint_client_security_group_ids = length(lookup(local.o, "collector-sg-id", "")) > 0 ? {
    collector = local.o["collector-sg-id"]
  } : {}
}

module "capacity" {
  source = "../../../../modules/ecs-capacity"

  environment                   = local.environment
  pools                         = local.pools
  max_instances_per_pool        = local.capacity_caps.per_pool
  max_instances_total           = local.capacity_caps.total
  host_security_group_ids       = [local.sg.app_host]
  service_connect_namespace_arn = aws_service_discovery_http_namespace.services.arn
  tags = {
    Project     = "forumkit"
    Environment = local.environment
    ManagedBy   = "opentofu"
    Lifecycle   = "runtime"
  }

  # Private live hosts need the NAT route before they can register with ECS.
  depends_on = [module.egress]
}

module "application" {
  source = "../../../../modules/application"

  environment                    = local.environment
  mode                           = var.mode
  ingress_enabled                = var.ingress_enabled
  cluster_arn                    = module.capacity.cluster_arn
  cluster_name                   = module.capacity.cluster_name
  capacity_providers             = [for k, n in module.capacity.capacity_provider_names : { name = n, weight = 1, base = 1 }]
  service_connect_namespace_arn  = aws_service_discovery_http_namespace.services.arn
  service_connect_namespace_name = local.service_namespace
  vpc_id                         = local.p["vpc-id"]
  public_subnet_ids              = local.public_subnet_ids
  app_subnet_ids                 = local.app_subnet_ids
  security_group_ids             = local.sg
  ports                          = local.ports
  images                         = local.images
  secret_arns = {
    for k in [
      "core_database_url", "identity_database_url", "better_auth_secret", "grpc_ca_cert",
      "core_server_cert", "core_server_key", "web_client_cert", "web_client_key",
    ] : k => lookup(var.secret_arns, k, null)
  }
  database_ca_bundle_parameter_arn = var.database_ca_bundle_parameter_arn
  kms_key_arn                      = local.p["kms-key-arn"]
  log_group_names                  = local.log_groups
  ecr_repository_arns = {
    for k in ["web", "identity", "core"] : k => local.p["ecr-${k}-arn"]
  }
  queue_arns = {
    for k in ["solver", "mail", "results"] : k => local.p["queue-${k}-arn"]
  }
  job_data_bucket_arn      = local.p["job-data-bucket-arn"]
  public_hostname          = var.public_hostname
  acm_certificate_arn      = var.acm_certificate_arn
  identity_public_callback = var.identity_public_callback
  collector_endpoint       = lookup(local.o, "collector-otlp-http-endpoint", null)
  live_scaling             = local.live_scaling

  depends_on = [terraform_data.mode_guards]
}

module "workers" {
  source = "../../../../modules/job-workers"

  environment       = local.environment
  artifacts         = var.mode == "dead" ? { solver = null, mailer = null } : var.worker_artifacts
  consumers_enabled = var.mode == "live" || (var.mode == "slim" && var.jobs_enabled)
  worker_role_arns = {
    solver = local.p["worker-solver-role-arn"]
    mailer = local.p["worker-mailer-role-arn"]
  }
  queue_arns = {
    for k in ["solver", "mail", "results"] : k => local.p["queue-${k}-arn"]
  }
  queue_urls = {
    for k in ["solver", "mail", "results"] : k => local.p["queue-${k}-url"]
  }
  artifacts_bucket_name = local.p["artifacts-bucket"]
  job_data_bucket_name  = local.p["job-data-bucket"]
  kms_key_arn           = local.p["kms-key-arn"]
  log_group_names = {
    solver = local.log_groups["solver"]
    mailer = local.log_groups["mailer"]
  }
}

module "interfaces" {
  source = "../../../../modules/interface-parameters"

  environment = local.environment
  boundary    = local.boundary

  values = {
    "cluster-name"           = module.capacity.cluster_name
    "cluster-arn"            = module.capacity.cluster_arn
    "service-namespace-arn"  = aws_service_discovery_http_namespace.services.arn
    "mode"                   = var.mode
    "ingress-enabled"        = tostring(var.ingress_enabled)
    "consumers-enabled"      = tostring(var.mode == "live" || (var.mode == "slim" && var.jobs_enabled))
    "primary-app-az"         = split(",", local.p["availability-zones"])[0]
    "egress-endpoints-ready" = tostring(length(local.interface_endpoints) > 0 || local.egress_mode != "none")
  }
}
