# The control plane's identity (AFK-3162): the cluster's own unless the
# installation names one, as a throwaway names afk-sandbox-cluster, so a hub
# that names none plans what it always did. Mocked providers: nothing is
# planned against Azure.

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

run "its_own" {
  command = plan
  assert {
    condition     = azurerm_kubernetes_cluster.this.identity[0].type == "SystemAssigned" && azurerm_kubernetes_cluster.this.identity[0].identity_ids == null
    error_message = "With no identity_id the cluster keeps its own, system-assigned identity."
  }
}

run "handed_one" {
  command = plan
  variables {
    identity_id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-sandbox-rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/afk-sandbox-cluster"
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.identity[0].type == "UserAssigned" && length(azurerm_kubernetes_cluster.this.identity[0].identity_ids) == 1 && contains(azurerm_kubernetes_cluster.this.identity[0].identity_ids, var.identity_id)
    error_message = "A named identity_id is the control plane's, user-assigned."
  }
}
