# An example AFK's hub root (AFK-807): its AKS cluster, node pools and
# maintenance windows, its DNS zone and (door.tf) its sign-in app
# registration, in one resource group. The modules are afk's, at the commit
# ../afk.commit names: afk's terraform-job delivery packs them beside this
# root under afk/ (AFK-1049).
#
# Applied by the hub's Terraform job (job/), as the managed identity the
# bootstrap root (bootstrap/) makes for it, from a landed commit.

terraform {
  required_version = ">= 1.10"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.81"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.10"
    }
    # The front door's (door.tf, AFK-810).
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.38"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.13"
    }
    # The hub module's transit encryption (AFK-1796).
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.13"
    }
  }

  backend "azurerm" {
    storage_account_name = "afkexampletfstate"
    container_name       = "tfstate"
    key                  = "example-hub.tfstate"
    use_azuread_auth     = true
  }
}

variable "subscription_id" {
  type = string
}

provider "azurerm" {
  subscription_id     = var.subscription_id
  storage_use_azuread = true
  # afk-terraform holds Contributor on afk-hub-rg alone, so it can't register
  # providers; the bootstrap does.
  resource_provider_registrations = "none"
  features {}
}

# For the hub's sign-in app registrations (AFK-810): afk-terraform holds
# Graph Application.ReadWrite.OwnedBy, and no more.
provider "azuread" {}

module "hub" {
  source = "../afk/deploy/terraform/modules/aks-hub"

  resource_group_name = "afk-hub-rg"
  cluster_name        = "afk-example"
  # Encrypted at host too (AFK-1063), once EncryptionAtHost is registered.
  host_encryption = true
  # WireGuard between nodes (AFK-1796), billed per node-hour.
  transit_encryption = true
  kubernetes_version = "1.36"
  dns_zone_name      = "afk.example.com"

  # One always-on Arm node, where the hub, its afk-pg, OpenBao and each
  # cell's agent and Zot run.
  system_pool = {
    vm_size         = "Standard_E4ps_v6"
    node_count      = 1
    os_disk_size_gb = 64
  }

  # The user pools: the cells' (cells.tf).
  pools = local.cell_pools

  # Sundays, clear of sittings (weekday daytime) and their six hours.
  maintenance = {
    day_of_week         = "Sunday"
    control_plane_start = "00:00"
    node_os_start       = "04:00"
    duration_hours      = 4
  }

  tags = { afk = "example" }
}

output "cluster_name" {
  value = module.hub.cluster_name
}

output "oidc_issuer_url" {
  value = module.hub.oidc_issuer_url
}

output "node_resource_group" {
  value = module.hub.node_resource_group
}

output "name_servers" {
  value = module.hub.name_servers
}
