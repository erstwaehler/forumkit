variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "mode" {
  description = "dead, slim, or live."
  type        = string
  validation {
    condition     = contains(["dead", "slim", "live"], var.mode)
    error_message = "mode must be dead, slim, or live."
  }
}

variable "ingress_enabled" {
  description = "Public ingress gate. The controller enables it only after services are healthy and disables it first when scaling down."
  type        = bool
}

variable "cluster_arn" {
  type = string
}

variable "cluster_name" {
  type = string
}

variable "capacity_providers" {
  description = "Capacity provider strategy per mode: list of {name, weight, base}."
  type = list(object({
    name   = string
    weight = number
    base   = number
  }))
}

variable "service_connect_namespace_arn" {
  type = string
}

variable "service_connect_namespace_name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "app_subnet_ids" {
  type = list(string)
}

variable "security_group_ids" {
  description = "Persistent service security groups from the network module."
  type = object({
    app_host = string
    web      = string
    identity = string
    core     = string
    database = string
  })
}

variable "ports" {
  type = object({
    web_http      = number
    identity_http = number
    core_grpc     = number
    core_http     = number
    postgres      = number
  })
}

variable "images" {
  description = "Immutable image references by digest. Required for every service the mode runs. Images need not exist for offline validation."
  type = map(object({
    repository = string
    digest     = string
  }))
  default = {}

  validation {
    condition     = alltrue([for i in values(var.images) : can(regex("^sha256:[a-f0-9]{64}$", i.digest))])
    error_message = "Every image must be pinned by a sha256 digest."
  }

  validation {
    condition     = alltrue([for k in keys(var.images) : contains(["web", "identity", "core", "traefik"], k)])
    error_message = "images keys must be web, identity, core, or traefik."
  }
}

variable "secret_arns" {
  description = "References to separately provisioned secret material. Values never enter state."
  type = object({
    core_database_url     = optional(string)
    identity_database_url = optional(string)
    better_auth_secret    = optional(string)
    grpc_ca_cert          = optional(string)
    core_server_cert      = optional(string)
    core_server_key       = optional(string)
    web_client_cert       = optional(string)
    web_client_key        = optional(string)
  })
  default = {}

  validation {
    condition = alltrue([
      for v in values(var.secret_arns) : v == null ? true : can(regex("^arn:aws:(secretsmanager|ssm):eu-central-1:[0-9]{12}:", v))
    ])
    error_message = "secret_arns must be Secrets Manager or SSM ARNs in eu-central-1."
  }
}

variable "database_ca_bundle_parameter_arn" {
  description = "SSM parameter (String) holding the public RDS CA bundle for TLS verification."
  type        = string
  default     = null
}

variable "kms_key_arn" {
  type = string
}

variable "log_group_names" {
  type = map(string)
}

variable "ecr_repository_arns" {
  type = map(string)
}

variable "queue_arns" {
  type = map(string)
}

variable "job_data_bucket_arn" {
  type = string
}

variable "public_hostname" {
  description = "Public hostname for the Web BFF, for example forum.example.org. DNS is owned outside this repository."
  type        = string
  default     = null
}

variable "acm_certificate_arn" {
  description = "ACM certificate for the live ALB. Required in live mode with ingress enabled."
  type        = string
  default     = null
}

variable "identity_public_callback" {
  description = "Route /api/auth/* to Identity through the public entry. Keep false until the callback design is reviewed."
  type        = bool
  default     = false
}

variable "collector_endpoint" {
  description = "Private OTLP endpoint (https://collector.<zone>:4318, TLS plus bearer token) from the o11y-runtime interface, or null."
  type        = string
  default     = null
}

variable "service_sizes" {
  description = "Per-service task CPU units and memory MiB. Test assumptions, not validated capacity."
  type = map(object({
    cpu    = number
    memory = number
  }))
  default = {
    web      = { cpu = 256, memory = 512 }
    identity = { cpu = 256, memory = 512 }
    core     = { cpu = 256, memory = 512 }
    traefik  = { cpu = 128, memory = 128 }
  }
}

variable "live_scaling" {
  description = "Per-service live baseline and finite maximum."
  type = map(object({
    min = number
    max = number
  }))
  default = {
    web      = { min = 2, max = 6 }
    identity = { min = 2, max = 4 }
    core     = { min = 2, max = 6 }
  }

  validation {
    condition = alltrue([
      for s in values(var.live_scaling) : s.min >= 2 && s.max >= s.min && s.max <= 10
    ])
    error_message = "live_scaling needs min >= 2 (two AZs) and a finite max <= 10 per service."
  }
}
