output "vpc_id" {
  value = aws_vpc.this.id
}

output "vpc_cidr" {
  value = aws_vpc.this.cidr_block
}

output "private_subnet_ids" {
  value = [for az in var.availability_zones : aws_subnet.private[az].id]
}

output "endpoint_subnet_ids" {
  description = "The endpoints subnets, one to each zone: where eks-hub and eks-cell put a closed network's interface endpoints."
  value       = [for az in var.availability_zones : aws_subnet.endpoints[az].id]
}

output "endpoints_cidr" {
  description = "The /24 the endpoints subnets share: a cell's network.endpointCidrs."
  value       = local.endpoints_cidr
}

output "public_subnet_ids" {
  value = [for az in var.availability_zones : aws_subnet.public[az].id]
}

output "nat_public_ips" {
  description = "Where the clusters' traffic leaves from: an allow-list entry for anything they call."
  value       = [for e in aws_eip.nat : e.public_ip]
}
