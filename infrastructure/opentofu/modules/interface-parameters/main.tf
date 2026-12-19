# Writes the non-secret cross-root interface contract:
#   /forumkit/<env>/interfaces/<boundary>/<name>
#
# Values are resource IDs, ARNs, private DNS names, ports, and AZ names only.
# A value that does not match one of the allow-listed shapes fails the plan,
# so a password, token, connection string, or PEM block cannot be published
# by mistake. Consumers read with aws_ssm_parameters_by_path; no consumer is
# ever granted read access to another root's state object.

locals {
  prefix = "/forumkit/${var.environment}/interfaces/${var.boundary}"


}

resource "aws_ssm_parameter" "this" {
  for_each = var.values

  name        = "${local.prefix}/${each.key}"
  description = "ForumKit ${var.environment} ${var.boundary} interface: ${each.key} (non-secret)"
  type        = "String"
  tier        = "Standard"
  data_type   = "text"
  value       = each.value
}
