# The cluster's version (AFK-2640): within the named minor it keeps the patch
# Azure runs, so a patch auto-upgrade plans nothing; another minor, or a hub
# not made yet, takes the version named. Mocked providers: nothing is planned
# against Azure.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_data "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg", location = "uksouth" }
  }
  mock_resource "azurerm_kubernetes_cluster" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c" }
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
run "no_cluster" {
  command = plan
  override_data {
    target = data.azapi_resource_list.clusters
    values = { output = { clusters = [] } }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.kubernetes_version == "1.36"
    error_message = "a hub not made yet takes the minor named"
  }
}
run "patched" {
  command = plan
  override_data {
    target = data.azapi_resource_list.clusters
    values = { output = { clusters = [{ name = "other", version = "1.35.9" }, { name = "c", version = "1.36.5" }] } }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.kubernetes_version == "1.36.5"
    error_message = "a patch within the named minor is kept"
  }
}
run "named_minor_unpatched" {
  command = plan
  override_data {
    target = data.azapi_resource_list.clusters
    values = { output = { clusters = [{ name = "c", version = "1.36" }] } }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.kubernetes_version == "1.36"
    error_message = "a cluster still at the bare minor stays there"
  }
}
run "minor_bump" {
  command = plan
  variables { kubernetes_version = "1.37" }
  override_data {
    target = data.azapi_resource_list.clusters
    values = { output = { clusters = [{ name = "c", version = "1.36.5" }] } }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.kubernetes_version == "1.37"
    error_message = "another minor is set by delivery"
  }
}
run "prefix_not_bare" {
  command = plan
  variables { kubernetes_version = "1.3" }
  override_data {
    target = data.azapi_resource_list.clusters
    values = { output = { clusters = [{ name = "c", version = "1.36.5" }] } }
  }
  assert {
    condition     = azurerm_kubernetes_cluster.this.kubernetes_version == "1.3"
    error_message = "1.36.5 is not a patch of 1.3"
  }
}
