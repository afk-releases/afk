output "client_id" {
  description = "The sign-in app's client id: the chart's identityProvider.clientId."
  value       = azuread_application.sign_in.client_id
}

output "tenant_id" {
  value = data.azuread_client_config.current.tenant_id
}

output "client_secret_expires" {
  description = "When the client secret lapses: in the ops manager's limits register."
  value       = azuread_application_password.sign_in.end_date
}

output "hostnames" {
  value = local.fqdn
}
