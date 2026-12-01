variable "resource_group_name" {
  description = "The hub's group, made by the bootstrap. Everything here goes in it."
  type        = string
}

variable "cluster_name" {
  type = string
}

variable "kubernetes_version" {
  description = "The minor version (e.g. \"1.36\"). Patches arrive by the patch channel, inside the control plane's window, and the cluster keeps the patch Azure runs within this minor."
  type        = string
}

variable "system_pool" {
  description = "The always-on pool: the hub and the cells' steady parts. A fixed count, never autoscaled."
  type = object({
    vm_size         = string
    node_count      = number
    os_disk_size_gb = number
  })
}

variable "pools" {
  description = <<-EOT
    The user node pools, by AKS pool name (at most 12 lowercase letters and digits). Each autoscales from zero to `max_nodes`.
    - `burst`: a burst pool, whose maximum alone moves without the user (AFK-1961). The rest are always-on to the delivery judge.
    - `spot`: Spot, evicted by deletion, at any price; AKS's Spot label and taint are added.
    - `labels` and `taints`: what places work on it, and keeps everything else off.
    - `rotation_name`: the temporary pool a rotation goes through; `tmp<name>` cut to 12 characters unless named.
  EOT
  type = map(object({
    vm_size          = string
    max_nodes        = number
    burst            = optional(bool, false)
    spot             = optional(bool, false)
    os_sku           = optional(string, "Ubuntu")
    workload_runtime = optional(string)
    os_disk_size_gb  = optional(number, 64)
    labels           = optional(map(string), {})
    taints           = optional(list(string), [])
    tags             = optional(map(string), {})
    rotation_name    = optional(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for name, p in var.pools : can(regex("^[a-z][a-z0-9]{0,11}$", name)) && (p.rotation_name == null || can(regex("^[a-z][a-z0-9]{0,11}$", p.rotation_name)))])
    error_message = "A pool's name and rotation name are at most 12 lowercase letters and digits, starting with a letter."
  }

  # A cut to 12 characters can give two pools one rotation name.
  validation {
    condition     = length(distinct(concat(["system", "systemtmp"], keys(var.pools), [for name, p in var.pools : coalesce(p.rotation_name, substr("tmp${name}", 0, 12))]))) == 2 + 2 * length(var.pools)
    error_message = "Every pool's name and rotation name differ from each other's and from system and systemtmp: name a rotation_name."
  }
}

variable "maintenance" {
  description = "Weekly windows, UTC, each at least 4 hours: the control plane's patches first, then the node OS image. Both stay clear of sittings and the six hours before one."
  type = object({
    day_of_week         = string
    control_plane_start = string # "HH:MM"
    node_os_start       = string # "HH:MM"
    duration_hours      = number
  })
}

variable "dns_zone_name" {
  description = "The public zone delegated to Azure DNS, under which the hub and its environments are named."
  type        = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "caa_issuers" {
  description = "The only certificate authorities that may issue for names under the zone (CAA). cert-manager's ClusterIssuers use Let's Encrypt."
  type        = list(string)
  default     = ["letsencrypt.org"]
}

variable "host_encryption" {
  description = "Encryption at host on every pool (AFK-1063): its temp disk and disk caches encrypted, beside the disks themselves. Set it once the subscription's EncryptionAtHost feature is registered (a person's command, as the example's README says): until then a plan that asks for it fails, so it's off unless an installation says so."
  type        = bool
  default     = false
}

variable "transit_encryption" {
  description = "WireGuard between the cluster's nodes (AFK-1796), through Advanced Container Networking Services, which Azure bills per node-hour: every pod's traffic to a pod on another node is encrypted. Needs Azure CNI powered by Cilium, as this cluster runs."
  type        = bool
  default     = false
}

variable "disk_encryption_set_id" {
  description = "A disk encryption set (the bootstrap's, with customer_managed_key) for the nodes' OS disks. Only at the cluster's creation."
  type        = string
  default     = null
}

variable "identity_id" {
  description = "A user-assigned identity for the cluster's control plane, by resource id, which a bootstrap made with the roles the cluster needs (a throwaway's afk-sandbox-cluster, AFK-3162). Only at the cluster's creation. Null: the cluster's own, system-assigned."
  type        = string
  default     = null
}

variable "subnets" {
  description = "Subnets of a network a bootstrap made, for a cluster that leaves only through that network's appliance (a throwaway's slot of afk-sandbox-net, AFK-4510): its nodes', and its API server's, delegated to AKS. The cluster then routes out by userDefinedRouting and its nodes reach the API server on its private address. Only at the cluster's creation. Null: an AKS-managed network, out through the load balancer."
  type = object({
    nodes = string
    api   = string
  })
  default = null
}
