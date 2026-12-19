variable "environment" {
  type = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be dev or prod."
  }
}

variable "boundary" {
  description = "Publishing state boundary."
  type        = string
  validation {
    condition     = contains(["bootstrap", "app-persistent", "app-runtime", "o11y-persistent", "o11y-runtime", "o11y"], var.boundary)
    error_message = "boundary must name a ForumKit state boundary."
  }
}

variable "values" {
  description = "Interface name => value. Lists are comma-joined. Non-secret shapes only."
  type        = map(string)

  validation {
    # `o11y` is the host-facing boundary of lifecycle contract v1, whose
    # names FK-003C reads as snake_case; every other boundary is kebab-case.
    condition = alltrue([
      for k in keys(var.values) : can(regex(var.boundary == "o11y" ? "^[a-z0-9][a-z0-9_]*$" : "^[a-z0-9][a-z0-9-]*$", k))
    ])
    error_message = "Interface names must be lowercase kebab-case (snake_case for the o11y boundary)."
  }

  validation {
    condition = alltrue(flatten([
      for v in values(var.values) : [
        for e in split(",", v) : anytrue([
          for shape in [
            "^arn:aws:[a-z0-9-]+:(eu-central-1)?:([0-9]{12})?:[A-Za-z0-9:/_.+=,@-]+$",
            "^(vpc|subnet|sg|rtb|vol|i|nat|vpce|eni|igw)-[0-9a-f]{8,17}$",
            "^Z[A-Z0-9]{5,32}$",
            "^eu-central-1[a-c]$",
            "^[0-9]{1,5}$",
            "^[a-z0-9][a-z0-9.-]*\\.(internal|eu-central-1\\.rds\\.amazonaws\\.com)$",
            "^[0-9]{12}\\.dkr\\.ecr\\.eu-central-1\\.amazonaws\\.com/forumkit/[a-z0-9/-]+$",
            "^https://sqs\\.eu-central-1\\.amazonaws\\.com/[0-9]{12}/forumkit-[a-z0-9-]+$",
            "^forumkit-[a-z0-9-]+$",
            "^forumkit/[a-z0-9/-]+$",
            "^/forumkit/[a-z0-9/-]+$",
            "^https://collector\\.[a-z0-9.-]+\\.internal:4318$",
            "^(dead|slim|live|true|false|dev|prod)$",
          ] : can(regex(shape, e))
        ])
      ]
    ]))
    error_message = "Interface values must be IDs, ARNs, private DNS names, ports, or AZ names. Secrets and connection strings are not allowed."
  }
}
