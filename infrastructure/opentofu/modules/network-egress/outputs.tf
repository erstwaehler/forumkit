output "nat_gateway_ids" {
  value = [for n in aws_nat_gateway.this : n.id]
}

output "interface_endpoint_ids" {
  value = { for k, e in aws_vpc_endpoint.interface : k => e.id }
}
