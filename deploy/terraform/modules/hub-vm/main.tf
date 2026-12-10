# One VM that runs a hub, its cell and their sessions as a one-node cluster
# (AFK-13697): its network, two public IPs, the network security group, the
# VM and its workshop disk. Applied by the hub's Terraform job as an identity
# with Contributor on the hub's group and no power to assign roles, so the VM
# has no identity: every Azure identity on it federates to the cluster's own
# issuer. What the node runs is the bring-up's, never Terraform's.

data "azurerm_resource_group" "hub" {
  name = var.resource_group_name
}

locals {
  location = data.azurerm_resource_group.hub.location
  # The door's and the environments Gateway's own 443, each on an address of
  # its own on the one interface.
  addresses = {
    door         = cidrhost(var.subnet_prefix, 4)
    environments = cidrhost(var.subnet_prefix, 5)
  }
}

resource "azurerm_virtual_network" "this" {
  name                = "${var.name}-net"
  resource_group_name = var.resource_group_name
  location            = local.location
  address_space       = [var.address_space]
  tags                = var.tags
}

resource "azurerm_subnet" "this" {
  name                 = "${var.name}-subnet"
  resource_group_name  = var.resource_group_name
  virtual_network_name = azurerm_virtual_network.this.name
  address_prefixes     = [var.subnet_prefix]
}

# Zone-redundant, so a rebuild in another zone keeps them and the records
# that name them. Replacing one moves a DNS record, so neither goes by plan.
resource "azurerm_public_ip" "this" {
  for_each            = local.addresses
  name                = "${var.name}-${each.key}"
  resource_group_name = var.resource_group_name
  location            = local.location
  sku                 = "Standard"
  allocation_method   = "Static"
  zones               = ["1", "2", "3"]
  tags                = var.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_network_interface" "this" {
  name                = "${var.name}-nic"
  resource_group_name = var.resource_group_name
  location            = local.location
  tags                = var.tags

  dynamic "ip_configuration" {
    for_each = local.addresses
    content {
      name                          = ip_configuration.key
      primary                       = ip_configuration.key == "door"
      subnet_id                     = azurerm_subnet.this.id
      private_ip_address_allocation = "Static"
      private_ip_address            = ip_configuration.value
      public_ip_address_id          = azurerm_public_ip.this[ip_configuration.key].id
    }
  }
}

# Inbound, 443 to the two addresses and nothing else from outside the
# network: Azure's own rules deny the rest. Port 22 opens only for a sitting.
resource "azurerm_network_security_group" "this" {
  name                = "${var.name}-nsg"
  resource_group_name = var.resource_group_name
  location            = local.location
  tags                = var.tags
}

resource "azurerm_network_security_rule" "https" {
  name                         = "https"
  resource_group_name          = var.resource_group_name
  network_security_group_name  = azurerm_network_security_group.this.name
  priority                     = 100
  direction                    = "Inbound"
  access                       = "Allow"
  protocol                     = "Tcp"
  source_address_prefix        = "Internet"
  source_port_range            = "*"
  destination_address_prefixes = values(local.addresses)
  destination_port_range       = "443"
}

resource "azurerm_network_security_rule" "ssh_sitting" {
  count                       = var.ssh_sitting == null ? 0 : 1
  name                        = "ssh-sitting"
  resource_group_name         = var.resource_group_name
  network_security_group_name = azurerm_network_security_group.this.name
  priority                    = 110
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_address_prefix       = "${var.ssh_sitting.from}/32"
  source_port_range           = "*"
  destination_address_prefix  = local.addresses.door
  destination_port_range      = "22"

  lifecycle {
    # A sitting closes the day it opens: on any later day the plan fails
    # until the variable is null again.
    precondition {
      condition     = var.ssh_sitting.date == formatdate("YYYY-MM-DD", plantimestamp())
      error_message = "The port 22 sitting of ${var.ssh_sitting.date} is still set. A sitting closes the same day, so set ssh_sitting to null."
    }
  }
}

resource "azurerm_subnet_network_security_group_association" "this" {
  subnet_id                 = azurerm_subnet.this.id
  network_security_group_id = azurerm_network_security_group.this.id
}

resource "azurerm_linux_virtual_machine" "this" {
  name                  = var.name
  resource_group_name   = var.resource_group_name
  location              = local.location
  size                  = var.vm_size
  zone                  = var.zone
  network_interface_ids = [azurerm_network_interface.this.id]
  admin_username        = var.admin_username
  # Security type Standard: no secure boot or vTPM, which Trusted Launch
  # would need, so the node can run Kata's nested VMs.
  secure_boot_enabled             = false
  vtpm_enabled                    = false
  disable_password_authentication = true
  encryption_at_host_enabled      = true
  tags                            = var.tags

  admin_ssh_key {
    username   = var.admin_username
    public_key = var.admin_ssh_key
  }

  # Azure's serial log and screenshot, for a person breaking glass.
  boot_diagnostics {}

  os_disk {
    name                 = "${var.name}-os"
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
    disk_size_gb         = var.os_disk_size_gb
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  lifecycle {
    prevent_destroy = true
    # The key is the person's to turn on the node; an image Canonical
    # publishes later is the node's to take by upgrade, never a new VM.
    ignore_changes = [admin_ssh_key, source_image_reference]
  }
}

resource "azurerm_managed_disk" "workshop" {
  name                 = "${var.name}-workshop"
  resource_group_name  = var.resource_group_name
  location             = local.location
  zone                 = var.zone
  storage_account_type = "PremiumV2_LRS"
  create_option        = "Empty"
  disk_size_gb         = var.workshop_disk.size_gb
  disk_iops_read_write = var.workshop_disk.iops
  disk_mbps_read_write = var.workshop_disk.mbps
  tags                 = var.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_virtual_machine_data_disk_attachment" "workshop" {
  managed_disk_id    = azurerm_managed_disk.workshop.id
  virtual_machine_id = azurerm_linux_virtual_machine.this.id
  lun                = 0
  # A Premium SSD v2 takes no host cache.
  caching = "None"
}
