# A hub's AKS cluster and its DNS zone. Applied by the hub's Terraform job as
# an identity with Contributor on the hub's group and no power to assign roles,
# so nothing here may need a role assignment.

data "azurerm_client_config" "current" {}

data "azurerm_resource_group" "hub" {
  name = var.resource_group_name
}

# What Azure runs now. The patch channel rewrites the cluster's
# kubernetesVersion to the patch it installs ("1.36" became "1.36.5" on the
# 25 Oct 2026 window, AFK-2640), so naming the minor alone would plan a
# version change after every auto-upgrade. Within the named minor the cluster
# keeps the patch Azure runs; another minor is set by delivery. A list of the
# group, so a hub not made yet reads none.
data "azapi_resource_list" "clusters" {
  type      = "Microsoft.ContainerService/managedClusters@2026-05-01"
  parent_id = data.azurerm_resource_group.hub.id
  response_export_values = {
    clusters = "value[].{name: name, version: properties.kubernetesVersion}"
  }
}

locals {
  listed_clusters = try(data.azapi_resource_list.clusters.output.clusters, null)
  running_version = one([
    for c in local.listed_clusters == null ? [] : local.listed_clusters :
    c.version if c.name == var.cluster_name
  ])
  kubernetes_version = (
    startswith(local.running_version == null ? "" : local.running_version, "${var.kubernetes_version}.")
    ? local.running_version : var.kubernetes_version
  )
}

resource "azurerm_kubernetes_cluster" "this" {
  name                = var.cluster_name
  resource_group_name = data.azurerm_resource_group.hub.name
  location            = data.azurerm_resource_group.hub.location
  dns_prefix          = var.cluster_name
  kubernetes_version  = local.kubernetes_version
  sku_tier            = "Free"
  tags                = var.tags

  # Sign-in is Entra's, and authorisation Azure RBAC's: no local accounts, so
  # no static admin kubeconfig exists. The bootstrap's policy denies a cluster
  # in this group that turns them back on.
  local_account_disabled            = true
  role_based_access_control_enabled = true
  azure_active_directory_role_based_access_control {
    azure_rbac_enabled = true
    tenant_id          = data.azurerm_client_config.current.tenant_id
  }

  oidc_issuer_enabled       = true
  workload_identity_enabled = true

  # The nodes' OS disks under the installation's own key (AFK-1063), where
  # its bootstrap made one. Only when the cluster is made: Azure can't change
  # it after.
  disk_encryption_set_id = var.disk_encryption_set_id

  automatic_upgrade_channel = "patch"
  node_os_upgrade_channel   = "NodeImage"

  default_node_pool {
    name                 = "system"
    vm_size              = var.system_pool.vm_size
    node_count           = var.system_pool.node_count
    auto_scaling_enabled = false
    os_sku               = "Ubuntu"
    os_disk_type         = "Managed"
    os_disk_size_gb      = var.system_pool.os_disk_size_gb
    # Its temp disk and its disks' caches encrypted too (AFK-1063). Turning
    # it on rotates the pool through systemtmp.
    host_encryption_enabled     = var.host_encryption
    temporary_name_for_rotation = "systemtmp"
    vnet_subnet_id              = try(var.subnets.nodes, null)
    tags                        = var.tags

    # One surge node at a time: the quota and the spend line both count it.
    upgrade_settings {
      max_surge = "1"
    }
  }

  # Its own identity, unless the installation hands it one (a throwaway's,
  # AFK-3162): an identity a bootstrap made and gave the disk encryption set's
  # Reader, so nothing here assigns a role.
  identity {
    type         = var.identity_id == null ? "SystemAssigned" : "UserAssigned"
    identity_ids = var.identity_id == null ? null : [var.identity_id]
  }

  # In a bootstrap's network (a throwaway's, AFK-4510) the nodes reach the
  # API server on its private address, so nothing needs its public name.
  dynamic "api_server_access_profile" {
    for_each = var.subnets == null ? [] : [var.subnets]
    content {
      virtual_network_integration_enabled = true
      subnet_id                           = api_server_access_profile.value.api
    }
  }

  # Cilium enforces the NetworkPolicies that keep a cell to its hub's door.
  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    network_data_plane  = "cilium"
    network_policy      = "cilium"
    load_balancer_sku   = "standard"
    # In a bootstrap's network the way out is its appliance, by the route the
    # bootstrap put on the subnet; else the load balancer's own IPs.
    outbound_type = var.subnets == null ? "loadBalancer" : "userDefinedRouting"

    # 4,000 SNAT ports a node rather than Azure's default of about 1,024
    # (AFK-1000): a cell's egress gateway puts all its sessions' tunnels
    # through one or two nodes, and AFK-990's load run lost 861 of 1,500
    # tunnels to one host to connect timeouts at the default. Azure counts
    # every pool's maximum, a rotation's temporary pool and surge against the
    # ports, and refused a roll needing 17 nodes on one IP's 64,000
    # (InsufficientOutboundPorts, AFK-2414), so the count of IPs follows the
    # pools (local.outbound_ips), at about £3 a month each past the first.
    dynamic "load_balancer_profile" {
      for_each = var.subnets == null ? [1] : []
      content {
        managed_outbound_ip_count = local.outbound_ips
        outbound_ports_allocated  = 4000
      }
    }
  }

  maintenance_window_auto_upgrade {
    frequency   = "Weekly"
    interval    = 1
    day_of_week = var.maintenance.day_of_week
    start_time  = var.maintenance.control_plane_start
    utc_offset  = "+00:00"
    duration    = var.maintenance.duration_hours
  }

  maintenance_window_node_os {
    frequency   = "Weekly"
    interval    = 1
    day_of_week = var.maintenance.day_of_week
    start_time  = var.maintenance.node_os_start
    utc_offset  = "+00:00"
    duration    = var.maintenance.duration_hours
  }

  lifecycle {
    # Destroying or replacing the cluster is a person's, never the job's.
    prevent_destroy = true
    # Advanced networking is azapi_update_resource.transit_encryption's below:
    # azurerm can't set its transit encryption, and would turn it off.
    ignore_changes = [network_profile[0].advanced_networking]
  }
}

# WireGuard between nodes (AFK-1796): Cilium encrypts every pod's traffic to
# a pod on another node, so the cluster's plain hops (the door to afk's
# server, a session to its cell agent and gateway, BuildKit, a cell's Zot)
# are encrypted wherever they cross nodes. A hop between two pods on one node
# never leaves it, and stays plain. It is part of Advanced Container
# Networking Services, billed per node-hour. The service won't run with both
# its observability and security off, so security is on, with FQDN policies
# and no L7 proxy: the cell's fence holds the restore drill's namespace to its
# backup store and Entra ID by name (AFK-6561), which only a toFQDNs rule can.
# Turning it on, or changing what it enforces, restarts Cilium on each node.
# Turning it off is a person's `az aks update --acns-transit-encryption-type
# none`, since removing this resource changes nothing in Azure.
resource "azapi_update_resource" "transit_encryption" {
  count       = var.transit_encryption ? 1 : 0
  type        = "Microsoft.ContainerService/managedClusters@2026-05-01"
  resource_id = azurerm_kubernetes_cluster.this.id
  body = {
    properties = {
      networkProfile = {
        advancedNetworking = {
          enabled       = true
          observability = { enabled = false }
          security = {
            enabled                 = true
            advancedNetworkPolicies = "FQDN"
            transitEncryption       = { type = "WireGuard" }
          }
        }
      }
    }
  }
}

# The user node pools (AFK-2552), each from var.pools by one block in ./pool.
# A pool's address says whether it is burst, since afk's Terraform job reads
# `burst` from the address with no instance key: the root's job/spec.json
# lists module.hub.module.burst.azurerm_kubernetes_cluster_node_pool.this.
# Moving a pool between the two is a `moved` block in the root.
locals {
  rotation = { for name, p in var.pools : name => coalesce(p.rotation_name, substr("tmp${name}", 0, 12)) }

  # The nodes Azure may count against the outbound ports at once: each pool
  # twice at its maximum (itself and a rotation's temporary pool of the same
  # size) and a surge node per 10, the system pool's one surge node included.
  # Over-counting costs an IP; under-counting a refused roll (AFK-2414).
  outbound_nodes = 2 * var.system_pool.node_count + 1 + sum(concat([0], [for p in var.pools : 2 * p.max_nodes + ceil(p.max_nodes / 10)]))
  outbound_ips   = max(1, ceil(local.outbound_nodes * 4000 / 64000))
}

module "burst" {
  source   = "./pool"
  for_each = { for name, p in var.pools : name => p if p.burst }

  name            = each.key
  pool            = each.value
  rotation_name   = local.rotation[each.key]
  cluster_id      = azurerm_kubernetes_cluster.this.id
  host_encryption = var.host_encryption
  subnet_id       = try(var.subnets.nodes, null)
  tags            = merge(var.tags, each.value.tags)

  # After every change to the cluster itself, azapi patches included: AKS
  # takes one operation on a cluster at a time, and refuses a pool's update
  # while the cluster's runs (AFK-1810's apply on 24 Oct, 409 EtagMismatch).
  depends_on = [azurerm_kubernetes_cluster.this, azapi_update_resource.transit_encryption]
}

module "pool" {
  source   = "./pool"
  for_each = { for name, p in var.pools : name => p if !p.burst }

  name            = each.key
  pool            = each.value
  rotation_name   = local.rotation[each.key]
  cluster_id      = azurerm_kubernetes_cluster.this.id
  host_encryption = var.host_encryption
  subnet_id       = try(var.subnets.nodes, null)
  tags            = merge(var.tags, each.value.tags)

  # After the cluster's own changes and the burst pools': one AKS operation at
  # a time (AFK-1810).
  depends_on = [azurerm_kubernetes_cluster.this, azapi_update_resource.transit_encryption, module.burst]
}

resource "azurerm_dns_zone" "this" {
  name                = var.dns_zone_name
  resource_group_name = data.azurerm_resource_group.hub.name
  tags                = var.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_dns_caa_record" "apex" {
  name                = "@"
  zone_name           = azurerm_dns_zone.this.name
  resource_group_name = data.azurerm_resource_group.hub.name
  ttl                 = 3600
  tags                = var.tags

  dynamic "record" {
    for_each = var.caa_issuers
    content {
      flags = 0
      tag   = "issue"
      value = record.value
    }
  }

  # Nobody may issue wildcards but the same authorities.
  dynamic "record" {
    for_each = var.caa_issuers
    content {
      flags = 0
      tag   = "issuewild"
      value = record.value
    }
  }
}
