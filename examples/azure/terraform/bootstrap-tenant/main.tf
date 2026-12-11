# An example AFK's tenant bootstrap root (AFK-7277): what defines a right,
# who may hold one, and the guards against afk's own identities. Only a
# person applies this, in their own terminal, signed in to Azure as
# themselves, at a landed commit: twice on a fresh install, before and after
# the hub root makes the cluster (the order is in README.md, Apply). It
# holds:
#
# - afk-bootstrap, the identity hub-bootstrap is delivered as, federated to
#   afk-bootstrap/terraform alone, and everything it holds: Contributor, Role
#   Based Access Control Administrator conditioned on the roles bootstrap/
#   assigns and the identities it names, a role of locks alone, and Key Vault
#   Crypto Officer on the vault whose keys bootstrap/ makes;
# - the Deny, at the tenant's root management group, on any federated
#   credential whose issuer isn't afk-example's;
# - Graph's Application.ReadWrite.OwnedBy for afk-terraform;
# - the people's grants, to the principals named here;
# - the role afk backup writer, which bootstrap/ assigns;
# - the deny on AKS local accounts in afk-hub-rg.
#
# Adding an identity to bootstrap/ means naming its principal below and
# applying this before the delivery that grants it anything.
#
# Its state is in afkexampletfstate's container `bootstrap`, which
# afk-terraform can't reach and the deployment identity holds no data role
# on. Its first apply grants the person the data role there, so it runs on a
# local state and moves it in afterwards. The person applying needs a write
# role on policy at the root management group, which a Global Administrator
# reaches by elevating their access.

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
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.13"
    }
  }

  backend "azurerm" {
    storage_account_name = "afkexampletfstate"
    container_name       = "bootstrap"
    key                  = "example-tenant.tfstate"
    use_azuread_auth     = true
  }
}

variable "subscription_id" {
  type = string
}

variable "tenant_id" {
  description = "The Entra tenant, whose root management group holds the Deny."
  type        = string
}

variable "cluster_oidc_issuer_url" {
  description = "afk-example's OIDC issuer, from the hub root's output once the cluster exists: the only issuer a federated credential may name, and the one afk-bootstrap federates to. Empty on the first apply, before the cluster: nothing is federated and the Deny waits."
  type        = string
  default     = ""
}

variable "admin_object_ids" {
  description = "Entra object ids of the people who administer the hub: the cluster, the vault's keys and the state."
  type        = list(string)
}

provider "azurerm" {
  subscription_id                 = var.subscription_id
  storage_use_azuread             = true
  resource_provider_registrations = "core"
  features {}
}

provider "azuread" {}

provider "azapi" {
  subscription_id = var.subscription_id
}

# The identities bootstrap/ made and assigns roles to: the condition names
# them, and no other.
data "azurerm_user_assigned_identity" "assigned" {
  for_each            = toset(["afk-terraform", "afk-example-openbao", "afk-example-pg-backup", "afk-example-cert-manager", "afk-example-pg-restore-drill"])
  name                = each.key
  resource_group_name = "afk-bootstrap-rg"
}

data "azurerm_key_vault" "hub" {
  name                = "afk-example-kv"
  resource_group_name = "afk-bootstrap-rg"
}

module "tenant" {
  source = "../../afk/deploy/terraform/modules/hub-bootstrap-tenant"

  location                      = "uksouth"
  bootstrap_resource_group_name = "afk-bootstrap-rg"
  hub_resource_group_name       = "afk-hub-rg"
  terraform_identity_name       = "afk-terraform"
  key_vault_name                = "afk-example-kv"
  state_account_name            = "afkexampletfstate"
  admin_object_ids              = var.admin_object_ids
  cluster_oidc_issuer_url       = var.cluster_oidc_issuer_url
  allowed_issuers               = compact([var.cluster_oidc_issuer_url])
  management_group_id           = "/providers/Microsoft.Management/managementGroups/${var.tenant_id}"
  key_vault_ids                 = [data.azurerm_key_vault.hub.id]
  assigned_principal_ids        = [for i in data.azurerm_user_assigned_identity.assigned : i.principal_id]

  backup_storage_account = {
    name                = "afkexamplebackups"
    resource_group_name = "afk-rg"
    container_name      = "pgbackups"
  }

  tags = { afk = "example" }
}

output "deployment_identity_client_id" {
  description = "Annotates afk-bootstrap/terraform (bootstrap/job/setup.sh)."
  value       = module.tenant.deployment_identity_client_id
}
