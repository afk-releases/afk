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
  description = "aws-bootstrap's cluster_oidc_issuer_url, for the parts that take their role by IRSA."
  value       = module.cluster.oidc_issuer_url
}

output "node_groups" {
  value = module.cluster.node_groups
}

output "hosted_zone_id" {
  value = local.zone_id
}

output "name_servers" {
  description = "Delegate the zone to these, at its parent, where it was made here; null where aws-bootstrap holds it."
  value       = var.hosted_zone_id == null ? aws_route53_zone.this[0].name_servers : null
}

output "efs_file_system_id" {
  value = aws_efs_file_system.home.id
}

output "door_endpoint_service_name" {
  description = "The door's endpoint service, for each cell root's door endpoint; null where door_principals is empty."
  value       = try(aws_vpc_endpoint_service.door[0].service_name, null)
}

output "bedrock_endpoint_id" {
  description = "The hub's Bedrock endpoint: one of the ids the Bedrock role's aws:SourceVpce names."
  value       = try(module.bedrock[0].id, null)
}

output "bastion_id" {
  description = "The bastion's instance id, the target of an SSM port forward to the door."
  value       = try(aws_instance.bastion[0].id, null)
}
