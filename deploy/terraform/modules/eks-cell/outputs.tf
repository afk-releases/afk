output "cluster_name" {
  value = module.cluster.cluster_name
}

output "endpoint" {
  value = module.cluster.endpoint
}

output "certificate_authority" {
  value = module.cluster.certificate_authority
}

output "oidc_issuer_url" {
  description = "aws-bootstrap's cluster_oidc_issuer_url in the cell's account, for any part that takes its role by IRSA."
  value       = module.cluster.oidc_issuer_url
}

output "node_groups" {
  value = module.cluster.node_groups
}

output "zot_host" {
  value = aws_route53_record.zot.fqdn
}

output "bedrock_endpoint_id" {
  description = "The cell's Bedrock endpoint: one of the ids the gateway's role's aws:SourceVpce names."
  value       = try(module.bedrock[0].id, null)
}

output "door_endpoint_id" {
  value = try(aws_vpc_endpoint.door[0].id, null)
}
