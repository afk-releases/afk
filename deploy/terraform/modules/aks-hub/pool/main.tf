# One user node pool of a hub's cluster (AFK-2552), written once for every
# pool the hub module is given. The hub module calls it twice, once for the
# burst pools and once for the rest, so a pool's address says which it is:
# afk's Terraform job reads `burst` from the address with no instance key.

variable "name" {
  type = string
}

variable "cluster_id" {
  type = string
}

variable "rotation_name" {
  type = string
}

variable "host_encryption" {
  type = bool
}

variable "tags" {
  type = map(string)
}

# The cluster's node subnet, where it has one (aks-hub's `subnets`).
variable "subnet_id" {
  type    = string
  default = null
}

# The hub module's `pools` entry, its defaults already filled in.
variable "pool" {
  type = object({
    vm_size          = string
    max_nodes        = number
    burst            = bool
    spot             = bool
    os_sku           = string
    workload_runtime = string
    os_disk_size_gb  = number
    labels           = map(string)
    taints           = list(string)
    tags             = map(string)
    rotation_name    = string
  })
}

resource "azurerm_kubernetes_cluster_node_pool" "this" {
  name                  = var.name
  kubernetes_cluster_id = var.cluster_id
  vm_size               = var.pool.vm_size
  # A change AKS applies by rotating the pool goes through a temporary pool of
  # this name (AFK-639): azurerm refuses a size or host encryption change
  # without one (AFK-2414).
  temporary_name_for_rotation = var.rotation_name
  os_sku                      = var.pool.os_sku
  workload_runtime            = var.pool.workload_runtime
  os_disk_type                = "Managed"
  host_encryption_enabled     = var.host_encryption
  os_disk_size_gb             = var.pool.os_disk_size_gb
  vnet_subnet_id              = var.subnet_id
  auto_scaling_enabled        = true
  min_count                   = 0
  max_count                   = var.pool.max_nodes
  node_count                  = 0
  mode                        = "User"
  priority                    = var.pool.spot ? "Spot" : null
  eviction_policy             = var.pool.spot ? "Delete" : null
  spot_max_price              = var.pool.spot ? -1 : null
  # AKS sets the Spot label and taint on every Spot pool; naming them keeps a
  # plan after the apply clean.
  node_labels = merge(var.pool.spot ? { "kubernetes.azure.com/scalesetpriority" = "spot" } : {}, var.pool.labels)
  node_taints = concat(var.pool.spot ? ["kubernetes.azure.com/scalesetpriority=spot:NoSchedule"] : [], var.pool.taints)
  tags        = var.tags

  # AKS's own defaults, declared, so a plan doesn't read them as drift. A Spot
  # pool takes no surge.
  dynamic "upgrade_settings" {
    for_each = var.pool.spot ? [] : [1]
    content {
      max_surge                     = "10%"
      drain_timeout_in_minutes      = 0
      node_soak_duration_in_minutes = 0
    }
  }

  lifecycle {
    # The autoscaler moves the count.
    ignore_changes = [node_count]
  }
}
