# The pools as data (AFK-2552): `terraform test` here, with mocked providers,
# checks the outbound count and refuses names that collide. Nothing is planned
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
}
run "none" {
  command = plan
  variables { pools = {} }
  assert {
    condition     = output.outbound_ip_count == 1
    error_message = "one IP with only the system pool"
  }
}
run "big" {
  command = plan
  variables { pools = { cella = { vm_size = "x", max_nodes = 20, burst = true } } }
  assert {
    condition     = output.outbound_ip_count == 3
    error_message = "3+40+2=45 nodes, 180000 ports, 3 IPs"
  }
}
run "name_collide" {
  command = plan
  variables { pools = { a = { vm_size = "x", max_nodes = 1 }, tmpa = { vm_size = "x", max_nodes = 1 } } }
  expect_failures = [var.pools]
}
run "cut_collide" {
  command = plan
  variables { pools = { abcdefghijk = { vm_size = "x", max_nodes = 1 }, abcdefghijz = { vm_size = "x", max_nodes = 1 } } }
  expect_failures = [var.pools]
}
run "systemtmp" {
  command = plan
  variables { pools = { a = { vm_size = "x", max_nodes = 1, rotation_name = "systemtmp" } } }
  expect_failures = [var.pools]
}
