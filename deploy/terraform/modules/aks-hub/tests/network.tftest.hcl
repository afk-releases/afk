# The cluster's network (AFK-4510): AKS's own and out through its load
# balancer unless the installation names a bootstrap's subnets, as a
# throwaway names a slot of afk-sandbox-net; then out by the route the
# bootstrap gave the subnet, and to its API server on its private address.
# Mocked providers: nothing is planned against Azure.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_data "azurerm_resource_group" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg", location = "uksouth" }
  }
}
mock_provider "azapi" {}
variables {
  resource_group_name = "rg"
  cluster_name        = "c"
  kubernetes_version  = "1.36"
  dns_zone_name       = "example.com"
  system_pool         = { vm_size = "x", node_count = 1, os_disk_size_gb = 64 }
  maintenance         = { day_of_week = "Sunday", control_plane_start = "00:00", node_os_start = "04:00", duration_hours = 4 }
  pools               = {}
}

run "aks_managed" {
  command = plan
  assert {
    condition     = azurerm_kubernetes_cluster.this.network_profile[0].outbound_type == "loadBalancer" && length(azurerm_kubernetes_cluster.this.network_profile[0].load_balancer_profile) == 1
    error_message = "With no subnets the cluster leaves through its load balancer's own IPs, as a hub always has."
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == null && length(azurerm_kubernetes_cluster.this.api_server_access_profile) == 0
    error_message = "With no subnets the cluster names no subnet and no API server integration."
  }
}

run "a_bootstraps_network" {
  command = plan
  variables {
    subnets = {
      nodes = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-sandbox-egress-rg/providers/Microsoft.Network/virtualNetworks/afk-sandbox-net/subnets/tw0-nodes"
      api   = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-sandbox-egress-rg/providers/Microsoft.Network/virtualNetworks/afk-sandbox-net/subnets/tw0-api"
    }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.network_profile[0].outbound_type == "userDefinedRouting" && length(azurerm_kubernetes_cluster.this.network_profile[0].load_balancer_profile) == 0
    error_message = "In a bootstrap's network the cluster leaves by the subnet's route, with no outbound IPs of its own."
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == var.subnets.nodes
    error_message = "The system pool sits in the node subnet."
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.api_server_access_profile[0].virtual_network_integration_enabled && azurerm_kubernetes_cluster.this.api_server_access_profile[0].subnet_id == var.subnets.api
    error_message = "The API server is integrated into the API subnet, so nodes need no public name for it."
  }
}
