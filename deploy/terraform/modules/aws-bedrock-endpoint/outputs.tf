output "id" {
  description = "The endpoint's id: what the admitted roles' aws:SourceVpce names, and what CloudTrail records as vpcEndpointId."
  value       = aws_vpc_endpoint.this.id
}
