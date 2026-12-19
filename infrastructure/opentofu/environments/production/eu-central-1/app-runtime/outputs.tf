output "mode" {
  value = var.mode
}

output "public_ingress" {
  value = module.application.public_ingress
}

output "alb_dns_name" {
  value = module.application.alb_dns_name
}

output "service_desired_counts" {
  value = module.application.desired_counts
}

output "nat_gateway_ids" {
  value = module.egress.nat_gateway_ids
}

output "interface_endpoint_ids" {
  value = module.egress.interface_endpoint_ids
}

output "autoscaling_group_names" {
  value = module.capacity.autoscaling_group_names
}
