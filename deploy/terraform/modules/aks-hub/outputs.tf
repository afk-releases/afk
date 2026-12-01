output "cluster_id" {
  description = "The cluster's resource id: what a cell's node pool attaches to."
  value       = azurerm_kubernetes_cluster.this.id
}

output "cluster_name" {
  value = azurerm_kubernetes_cluster.this.name
}

output "oidc_issuer_url" {
  description = "Goes into the bootstrap's cluster_oidc_issuer_url, which federates the hub's identities to it."
  value       = azurerm_kubernetes_cluster.this.oidc_issuer_url
}

output "node_resource_group" {
  description = "Where AKS bills the nodes (MC_…), which is why the budget is the subscription's."
  value       = azurerm_kubernetes_cluster.this.node_resource_group
}

output "name_servers" {
  description = "The NS records to add for the zone at its parent's DNS host."
  value       = azurerm_dns_zone.this.name_servers
}

output "cluster_principal_id" {
  description = "The cluster's own identity: the bootstrap's cluster_principal_id, which reads a customer-managed key's disk encryption set (AFK-1063)."
  value       = azurerm_kubernetes_cluster.this.identity[0].principal_id
}

output "outbound_ip_count" {
  description = "The managed outbound IPs the pools' maxima came to (AFK-2552)."
  value       = local.outbound_ips
}
