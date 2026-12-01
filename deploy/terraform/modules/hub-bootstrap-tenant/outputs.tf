output "deployment_identity_client_id" {
  description = "The client id the deployment identity's service account is annotated with."
  value       = azurerm_user_assigned_identity.deployment.client_id
}

output "deployment_identity_principal_id" {
  value = azurerm_user_assigned_identity.deployment.principal_id
}

output "assign_condition" {
  description = "The condition on the deployment identity's Role Based Access Control Administrator assignments, for a read after the apply."
  value       = local.assign_condition
}

output "backup_writer_role_definition_id" {
  description = "The role afk backup writer, which hub-bootstrap assigns to the backup identities; null with no backup account."
  value       = var.backup_storage_account == null ? null : azurerm_role_definition.backup_writer[0].role_definition_resource_id
}

output "aks_no_local_accounts_id" {
  description = "The deny on AKS local accounts, for a root that assigns it to another group too."
  value       = azurerm_policy_definition.aks_no_local_accounts.id
}
