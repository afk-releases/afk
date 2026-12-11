# The hub's VM (AFK-13697): one zone, security type Standard, no identity,
# two public IPs on its one interface, 443 alone standing, and port 22 for
# one sitting's address and day. Mocked providers: nothing is planned
# against Azure.

mock_provider "azurerm" {
  mock_data "azurerm_resource_group" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg", location = "uksouth" }
  }
  mock_resource "azurerm_public_ip" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/ip" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/n/subnets/s" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Network/networkSecurityGroups/nsg" }
  }
  mock_resource "azurerm_network_interface" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/nic" }
  }
  mock_resource "azurerm_linux_virtual_machine" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm" }
  }
  mock_resource "azurerm_managed_disk" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Compute/disks/d" }
  }
}

variables {
  name                = "hub"
  resource_group_name = "rg"
  zone                = "1"
  vm_size             = "Standard_E8as_v6"
  admin_ssh_key       = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBloW2BAM3irzBkVZ4AhkdGL6+sYv0Woc+Lsp+bPj+t+ fixture"
  workshop_disk       = { size_gb = 1024 }
}

run "the_vm" {
  command = apply
  assert {
    condition     = azurerm_linux_virtual_machine.this.zone == "1" && azurerm_managed_disk.workshop.zone == "1"
    error_message = "The VM and its workshop disk sit in the one zone named."
  }
  assert {
    condition     = length(azurerm_linux_virtual_machine.this.identity) == 0
    error_message = "The VM has no managed identity."
  }
  assert {
    condition     = !azurerm_linux_virtual_machine.this.secure_boot_enabled && !azurerm_linux_virtual_machine.this.vtpm_enabled
    error_message = "Security type Standard: no secure boot or vTPM, so Kata's nested VMs run."
  }
  assert {
    condition     = azurerm_linux_virtual_machine.this.encryption_at_host_enabled && azurerm_linux_virtual_machine.this.disable_password_authentication
    error_message = "The VM is encrypted at host and takes a key, never a password."
  }
  assert {
    condition     = one(azurerm_linux_virtual_machine.this.admin_ssh_key).public_key == var.admin_ssh_key
    error_message = "The VM admits the one key named."
  }
  assert {
    condition     = azurerm_linux_virtual_machine.this.source_image_reference[0].offer == "ubuntu-24_04-lts" && azurerm_linux_virtual_machine.this.source_image_reference[0].sku == "server"
    error_message = "Ubuntu 24.04 on x86."
  }
  assert {
    condition     = azurerm_managed_disk.workshop.storage_account_type == "PremiumV2_LRS" && azurerm_managed_disk.workshop.disk_size_gb == 1024 && azurerm_managed_disk.workshop.disk_iops_read_write == 3000 && azurerm_managed_disk.workshop.disk_mbps_read_write == 125
    error_message = "The workshop disk is a Premium SSD v2 of the size named, at its baseline IOPS and throughput."
  }
  assert {
    condition     = azurerm_virtual_machine_data_disk_attachment.workshop.lun == 0 && azurerm_virtual_machine_data_disk_attachment.workshop.caching == "None"
    error_message = "The workshop disk is attached at LUN 0 with no host cache."
  }
}

run "two_public_ips_on_one_interface" {
  command = apply
  assert {
    condition     = length(azurerm_network_interface.this.ip_configuration) == 2 && alltrue([for c in azurerm_network_interface.this.ip_configuration : c.public_ip_address_id != null && c.private_ip_address_allocation == "Static"])
    error_message = "The interface carries two addresses, each with a public IP of its own."
  }
  assert {
    condition     = alltrue([for ip in azurerm_public_ip.this : ip.sku == "Standard" && ip.allocation_method == "Static"])
    error_message = "Both public IPs are Standard and static."
  }
  assert {
    condition     = one(azurerm_virtual_network.this.address_space) == "10.30.0.0/16" && one(azurerm_subnet.this.address_prefixes) == "10.30.0.0/24"
    error_message = "The VM's network is 10.30.0.0/16, clear of the cluster's 10.0.0.0/16 and 10.244.0.0/16."
  }
}

run "https_alone_standing" {
  command = apply
  assert {
    condition     = azurerm_network_security_rule.https.destination_port_range == "443" && azurerm_network_security_rule.https.access == "Allow" && toset(azurerm_network_security_rule.https.destination_address_prefixes) == toset(["10.30.0.4", "10.30.0.5"])
    error_message = "443 is admitted to the door's and the environments Gateway's addresses."
  }
  assert {
    condition     = length(azurerm_network_security_rule.ssh_sitting) == 0
    error_message = "With no sitting, nothing admits 22."
  }
  assert {
    condition     = azurerm_subnet_network_security_group_association.this.network_security_group_id == azurerm_network_security_group.this.id
    error_message = "The group guards the VM's subnet."
  }
}

run "a_sitting_today" {
  command = plan
  variables {
    ssh_sitting = { from = "203.0.113.7", date = formatdate("YYYY-MM-DD", timestamp()) }
  }
  assert {
    condition     = azurerm_network_security_rule.ssh_sitting[0].source_address_prefix == "203.0.113.7/32" && azurerm_network_security_rule.ssh_sitting[0].destination_port_range == "22" && azurerm_network_security_rule.ssh_sitting[0].access == "Allow"
    error_message = "A sitting admits 22 from its one address alone."
  }
}

run "a_sitting_left_open_past_its_day" {
  command = plan
  variables {
    ssh_sitting = { from = "203.0.113.7", date = "2026-01-01" }
  }
  expect_failures = [azurerm_network_security_rule.ssh_sitting]
}

run "a_sitting_from_a_range" {
  command = plan
  variables {
    ssh_sitting = { from = "203.0.113.0/24", date = formatdate("YYYY-MM-DD", timestamp()) }
  }
  expect_failures = [var.ssh_sitting]
}

run "a_network_over_the_pods" {
  command = plan
  variables {
    address_space = "10.244.0.0/16"
  }
  expect_failures = [var.address_space]
}

run "a_network_over_the_services" {
  command = plan
  variables {
    address_space = "10.0.0.0/16"
  }
  expect_failures = [var.address_space]
}

run "a_wider_network_holding_the_pods" {
  command = plan
  variables {
    address_space = "10.240.0.0/12"
  }
  expect_failures = [var.address_space]
}
