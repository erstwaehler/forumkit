variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "pools" {
  description = "Capacity pools. Empty in dead mode. Sizes are test assumptions, not validated capacity."
  type = map(object({
    instance_types   = list(string)
    subnet_ids       = list(string)
    public_ip        = bool
    spot             = bool
    min_size         = number
    max_size         = number
    desired_capacity = number
    root_volume_gb   = number
    default_weight   = number
    default_base     = number
  }))

  validation {
    condition = alltrue([
      for p in values(var.pools) : alltrue([
        for t in p.instance_types : can(regex("^[a-z][0-9]+g[a-z]*\\.[a-z0-9]+$", t))
      ]) && length(p.instance_types) >= 1
    ])
    error_message = "Only Graviton (ARM64) instance families are allowed, for example t4g or m7g."
  }

  validation {
    condition = alltrue([
      for p in values(var.pools) :
      p.min_size >= 0 && p.max_size >= 1 && p.min_size <= p.max_size &&
      p.desired_capacity >= p.min_size && p.desired_capacity <= p.max_size
    ])
    error_message = "Each pool needs 0 <= min <= desired <= max and max >= 1."
  }

  validation {
    condition     = alltrue([for p in values(var.pools) : p.max_size <= var.max_instances_per_pool])
    error_message = "Pool max_size exceeds the reviewed scale cap (max_instances_per_pool)."
  }

  validation {
    condition     = sum(concat([0], [for p in values(var.pools) : p.max_size])) <= var.max_instances_total
    error_message = "Total pool max_size exceeds the reviewed environment cap (max_instances_total)."
  }

  validation {
    condition     = alltrue([for p in values(var.pools) : p.root_volume_gb >= 30 && p.root_volume_gb <= 100])
    error_message = "root_volume_gb must be between 30 and 100."
  }
}

variable "max_instances_per_pool" {
  description = "Hard upper bound for any single pool."
  type        = number
  default     = 6
  validation {
    condition     = var.max_instances_per_pool >= 1 && var.max_instances_per_pool <= 10
    error_message = "max_instances_per_pool must be between 1 and 10."
  }
}

variable "max_instances_total" {
  description = "Hard upper bound across all pools."
  type        = number
  default     = 8
  validation {
    condition     = var.max_instances_total >= 1 && var.max_instances_total <= 12
    error_message = "max_instances_total must be between 1 and 12."
  }
}

variable "host_security_group_ids" {
  type = list(string)
}

variable "service_connect_namespace_arn" {
  type = string
}

variable "ami_id_override" {
  description = "Pinned AMI for reproducible rollouts. null uses the current ECS-optimized AL2023 ARM64 AMI."
  type        = string
  default     = null
}

variable "tags" {
  description = "Tags propagated to instances and volumes."
  type        = map(string)
}
