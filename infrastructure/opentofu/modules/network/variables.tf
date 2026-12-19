variable "environment" {
  description = "ForumKit environment short name."
  type        = string

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "vpc_cidr" {
  description = "Environment VPC CIDR. Development and Production must not overlap."
  type        = string

  validation {
    condition     = can(cidrnetmask(var.vpc_cidr)) && endswith(var.vpc_cidr, "/16")
    error_message = "vpc_cidr must be a valid /16 block."
  }
}

variable "availability_zones" {
  description = "Exactly two eu-central-1 AZs. Index 0 is the primary application AZ."
  type        = list(string)

  validation {
    condition = (
      length(var.availability_zones) == 2 &&
      length(distinct(var.availability_zones)) == 2 &&
      alltrue([for az in var.availability_zones : startswith(az, "eu-central-1")])
    )
    error_message = "availability_zones must be two distinct eu-central-1 zones."
  }
}

variable "private_zone_name" {
  description = "Private Route 53 zone for service names, for example dev.forumkit.internal."
  type        = string

  validation {
    condition     = endswith(var.private_zone_name, ".internal")
    error_message = "private_zone_name must use the reserved .internal suffix."
  }
}
