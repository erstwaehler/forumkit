variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "egress_mode" {
  description = "none, nat_single_az, or nat_per_az. Only `live` may select a NAT mode."
  type        = string
  validation {
    condition     = contains(["none", "nat_single_az", "nat_per_az"], var.egress_mode)
    error_message = "egress_mode must be none, nat_single_az, or nat_per_az."
  }
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "app_route_table_ids" {
  type = list(string)
}

variable "interface_endpoints" {
  description = "Interface endpoint service suffixes, for example ssm or ecr.api. Each is billed per AZ-hour."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([for e in var.interface_endpoints : contains([
      "ssm", "ssmmessages", "ec2messages", "ecr.api", "ecr.dkr", "logs",
      "secretsmanager", "kms", "sts", "ecs", "ecs-agent", "ecs-telemetry", "sqs",
    ], e)])
    error_message = "interface_endpoints contains a service that is not on the reviewed list."
  }

  validation {
    condition     = length(var.interface_endpoints) <= 13
    error_message = "interface_endpoints is bounded to the reviewed list."
  }
}

variable "endpoint_subnet_ids" {
  description = "Subnets for interface endpoint ENIs. One subnet keeps cost bounded."
  type        = list(string)
  default     = []
}

variable "endpoint_client_security_group_ids" {
  description = "Named security groups allowed to reach interface endpoints."
  type        = map(string)
  default     = {}
}
