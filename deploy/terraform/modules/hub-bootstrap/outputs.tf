output "terraform_identity_client_id" {
  description = "The client id the hub's Terraform job's service account is annotated with."
  value       = azurerm_user_assigned_identity.terraform.client_id
}

output "workload_identity_client_ids" {
  description = "Client ids of the hub's workload identities, by key."
  value       = { for k, id in azurerm_user_assigned_identity.workload : k => id.client_id }
}

output "key_vault_uri" {
  value = azurerm_key_vault.this.vault_uri
}

output "seal_key_name" {
  value = var.seal_key_name
}

output "federated" {
  description = "Whether the federated credentials exist yet (they wait for the cluster's OIDC issuer)."
  value       = local.cluster_ready
}

output "disk_encryption_set_id" {
  description = "The disk encryption set the hub root and its storage class use, where customer_managed_key is on (AFK-1063); null otherwise."
  value       = length(azurerm_disk_encryption_set.this) > 0 ? azurerm_disk_encryption_set.this[0].id : null
}

output "issuer_url" {
  description = "The issuer's URL, the static website's endpoint as Azure gives it, trailing slash included; null with no issuer_account_name."
  value       = length(azurerm_storage_account.issuer) > 0 ? azurerm_storage_account.issuer[0].primary_web_endpoint : null
}

output "volumes_resource_group_id" {
  value = length(azurerm_resource_group.volumes) > 0 ? azurerm_resource_group.volumes[0].id : null
}
