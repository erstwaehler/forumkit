# Outputs are for operators only. Other roots read the SSM interface
# contract, never this state.

output "interface_prefix" {
  value = module.interfaces.prefix
}

output "database_auto_pause_configured" {
  value = module.database.auto_pause_configured
}
