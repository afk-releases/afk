variable "name" {
  description = "The VM's name, and the prefix of everything made beside it."
  type        = string
}

variable "resource_group_name" {
  description = "The group everything here goes in, made by the bootstrap."
  type        = string
}

variable "zone" {
  description = "The availability zone the VM and its workshop disk are pinned to: a Premium SSD v2 attaches only to a zonal VM."
  type        = string
}

variable "vm_size" {
  type = string
}

variable "admin_username" {
  type    = string
  default = "afk"
}

variable "admin_ssh_key" {
  description = "The one person's public key the VM admits, set when it is made and ignored after, since azurerm replaces a VM whose admin key changes. The person turns it on the node."
  type        = string
}

variable "address_space" {
  description = "The VM's network, a /16 or smaller clear of the cluster's service range 10.0.0.0/16 and pod range 10.244.0.0/16, so a node address never shadows a ClusterIP or a pod."
  type        = string
  default     = "10.30.0.0/16"
  validation {
    condition     = tonumber(split("/", var.address_space)[1]) >= 16 && !contains(["10.0", "10.244"], join(".", slice(split(".", cidrhost(var.address_space, 0)), 0, 2)))
    error_message = "address_space overlaps the cluster's 10.0.0.0/16 or 10.244.0.0/16."
  }
}

variable "subnet_prefix" {
  type    = string
  default = "10.30.0.0/24"
}

variable "os_disk_size_gb" {
  type    = number
  default = 64
}

variable "workshop_disk" {
  description = "The workshop's Premium SSD v2, which sessions' homes and the node's images are carved from: its size, and the IOPS and throughput it is provisioned at (3,000 and 125 MB/s are its baseline, free with the size)."
  type = object({
    size_gb = number
    iops    = optional(number, 3000)
    mbps    = optional(number, 125)
  })
}

variable "ssh_sitting" {
  description = "A sitting's port 22, from one address, for the one UTC day `date` names (YYYY-MM-DD). Null, as it stands between sittings, admits nothing on 22. A plan on a later day while it is still set fails, so the sitting is closed by the next delivery."
  type = object({
    from = string
    date = string
  })
  default = null
  validation {
    condition     = var.ssh_sitting == null || can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}$", var.ssh_sitting.from))
    error_message = "ssh_sitting.from is one IPv4 address, with no prefix length."
  }
  validation {
    condition     = var.ssh_sitting == null || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", var.ssh_sitting.date))
    error_message = "ssh_sitting.date is the sitting's UTC day, YYYY-MM-DD."
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}
