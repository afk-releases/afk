# The cells in the hub's own cluster (AFK-811): each with a node pool of its
# own, from zero, where its BuildKit and its clients' workloads run, tainted so
# nothing else lands there; its agent and Zot run on the always-on system
# node. Each cell's Zot is named in the zone at its fixed ClusterIP, so the
# cell's nodes pull from it over TLS. Size each pool's maximum inside the
# installation's spend ceiling.

# A cell that is `sandboxed` (AFK-1135) runs its sessions' and checks' pods
# under AKS's pod sandboxing, Kata: a VM per pod, so a container escape
# doesn't reach the node's other pods. Its pool is then Azure Linux with the
# KataVmIsolation workload runtime, which needs an x86 size with nested
# virtualization (Dsv6, not the Arm Dpsv6), and every other pod of the cell
# still runs on runc there. Switching it replaces the pool, so it is done
# while no session runs in the cell; the cell's fence names the runtime class
# (`sandbox.runtimeClassName: kata-vm-isolation` in its values) in a delivery
# of its fence target. It costs about 1.5x a Do's checks and 1.5-2x the node
# spend per session: *Cells* says what, and how to turn it on.
variable "cells" {
  description = "Each cell in this cluster: its pool's size, its Zot's fixed ClusterIP, its environments Gateway's public IP once it has one, and whether its sessions run sandboxed (Kata)."
  type = map(object({
    vm_size   = string
    max_nodes = number
    zot_ip    = string
    env_ip    = optional(string)
    sandboxed = optional(bool, false)
  }))
  default = {}

  validation {
    condition     = alltrue([for c in var.cells : !c.sandboxed || !can(regex("^Standard_[A-Za-z]+[0-9]+[a-z]*p[a-z]*_v[0-9]+$", c.vm_size))])
    error_message = "A sandboxed cell's pool is x86 (Dsv6, say): Kata doesn't run on Arm sizes."
  }
}

# Each cell's pool, as the hub module's data (AFK-2552): a burst pool, so its
# maximum moves on the pace rule alone. A pool added to the cluster is an entry
# here or beside it, never an edit to the module.
locals {
  cell_pools = {
    for name, c in var.cells : "cell${name}" => {
      vm_size          = c.vm_size
      max_nodes        = c.max_nodes
      burst            = true
      os_sku           = c.sandboxed ? "AzureLinux" : "Ubuntu"
      workload_runtime = c.sandboxed ? "KataVmIsolation" : null
      labels           = { "afk.dev-squad.com/cell" = name }
      taints           = ["afk.dev-squad.com/cell=${name}:NoSchedule"]
      tags             = { cell = name }
    }
  }
}

resource "azurerm_dns_a_record" "cell_zot" {
  for_each            = var.cells
  name                = "zot.${each.key}"
  zone_name           = "afk.example.com"
  resource_group_name = "afk-hub-rg"
  ttl                 = 300
  records             = [each.value.zot_ip]

  depends_on = [module.hub]
}

# Each cell's environments (AFK-814): `<env>-<product>.<cell>.afk.example.com`,
# every one under this one wildcard, at the public IP of the cell's own
# `environments` Gateway (afk/deploy/cell/chart/templates/environments.yaml). The
# IP lives as long as the Envoy Service the Gateway makes, as the door's does:
# a Gateway made again with a new one means changing `env_ip` and delivering
# hub-infra. Zot's own record is more specific, so it still names Zot.
resource "azurerm_dns_a_record" "cell_environments" {
  for_each            = { for name, cell in var.cells : name => cell if cell.env_ip != null }
  name                = "*.${each.key}"
  zone_name           = "afk.example.com"
  resource_group_name = "afk-hub-rg"
  ttl                 = 300
  records             = [each.value.env_ip]

  depends_on = [module.hub]
}
