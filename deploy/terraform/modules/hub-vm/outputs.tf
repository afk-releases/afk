output "vm_id" {
  value = azurerm_linux_virtual_machine.this.id
}

output "public_ips" {
  description = "The door's and the environments Gateway's public addresses, by name."
  value       = { for k, ip in azurerm_public_ip.this : k => ip.ip_address }
}

output "private_ips" {
  value = local.addresses
}

output "workshop_disk_id" {
  value = azurerm_managed_disk.workshop.id
}
