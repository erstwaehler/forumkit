variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "artifacts" {
  description = "Built worker artifacts. null means the worker is not deployed."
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

  validation {
    condition     = alltrue([for k in keys(var.artifacts) : contains(["solver", "mailer"], k)])
    error_message = "Only solver and mailer workers are defined."
  }

  validation {
    condition = alltrue([
      for a in values(var.artifacts) : a == null ? true : (
        a.max_concurrency >= 2 && a.max_concurrency <= 10 &&
        a.timeout_seconds >= 1 && a.timeout_seconds <= 900 &&
        a.memory_mb >= 128 && a.memory_mb <= 3008 &&
        length(a.s3_object_version) > 0 &&
        can(regex("^[A-Za-z0-9+/]{43}=$", a.sha256_base64))
      )
    ])
    error_message = "Worker artifacts need a pinned object version, a base64 SHA-256, concurrency 2-10, timeout <= 900 s, and memory 128-3008 MB."
  }
}

variable "consumers_enabled" {
  description = "Whether queue consumption is enabled in the selected mode."
  type        = bool
}

variable "worker_role_arns" {
  type = map(string)
}

variable "queue_arns" {
  type = map(string)
}

variable "queue_urls" {
  type = map(string)
}

variable "artifacts_bucket_name" {
  type = string
}

variable "job_data_bucket_name" {
  type = string
}

variable "kms_key_arn" {
  type = string
}

variable "log_group_names" {
  type = map(string)
}
