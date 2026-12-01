# An example AFK's bootstrap root (AFK-807): the half delivered as target
# hub-bootstrap (AFK-7277), by the deployment identity bootstrap-tenant/
# makes, on a person's approval of each saved plan that matches the commit's
# expected-changes. It holds the resource groups, identities and their role
# assignments, the Key Vault and its keys, Terraform's state account, the
# backup store's settings, the budget, quotas and locks. It defines no role,
# grants nothing in Graph, makes no person's grant and sets no guard against
# afk's identities: those are bootstrap-tenant/'s, a person's own apply.
#
# Its state is in the cluster: Terraform's kubernetes backend in namespace
# afk-bootstrap-state, which only the job's service account
# (afk-bootstrap/terraform) can read. job/setup.sh makes both namespaces.
#
# A fresh install runs in this order (README.md, Apply), since each root
# reads what the other made, every person's grant is ../bootstrap-tenant/'s,
# and this root's backend is the hub's cluster:
# 1. A person applies this root as themselves, with tenant_applied = false
#    and a backend_override.tf holding a local backend: the groups,
#    identities, vault and state account, but no keys, which need the tenant
#    root's Key Vault Crypto Officer grants, no assignment of the backup
#    writers' role, which the tenant root defines, and no federated
#    credential, which waits for the cluster's issuer.
# 2. They apply ../bootstrap-tenant/ with no issuer, on a local state they
#    then move into afkexampletfstate: their own grants on the hub's group,
#    the vault and the state account, which the next steps need, and
#    afk-bootstrap with its grants, not yet federated.
# 3. They apply the hub root (../), whose state is in afkexampletfstate: the
#    cluster and its issuer.
# 4. They apply ../bootstrap-tenant/ again with that issuer: afk-bootstrap's
#    federated credential and the Deny on outside issuers.
# 5. They run job/setup.sh with the deployment identity's client id, which
#    makes afk-bootstrap and afk-bootstrap-state.
# 6. They apply this root again, with tenant_applied = true and the issuer,
#    after swapping the override for a kubernetes backend through their own
#    kubeconfig and `terraform init -migrate-state`: the seal key, the
#    federated credentials and the writers' assignments, before the cluster
#    base and OpenBao need them. Then they delete the override.
# 7. From then on, deliveries of hub-bootstrap take this root.

terraform {
  required_version = ">= 1.10"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.81"
    }
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.13"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.13"
    }
  }

  # A Secret in afk-bootstrap-state, through the job's service account.
  backend "kubernetes" {
    secret_suffix     = "hub-bootstrap"
    namespace         = "afk-bootstrap-state"
    in_cluster_config = true
  }
}

variable "subscription_id" {
  type = string
}

variable "cluster_oidc_issuer_url" {
  description = "afk-example's OIDC issuer, from the hub root's output once the cluster exists."
  type        = string
  default     = ""
}

variable "tenant_applied" {
  description = "False only for a fresh install's first apply, before bootstrap-tenant/ (above)."
  type        = bool
  default     = true
}

variable "budget_emails" {
  description = "Who the budget's alerts go to: people's addresses, written here since this root reads no person's identity."
  type        = list(string)
}

provider "azurerm" {
  subscription_id                 = var.subscription_id
  storage_use_azuread             = true
  resource_provider_registrations = "core"
  features {
    key_vault {
      purge_soft_delete_on_destroy = false
    }
    # The deployment identity holds no data-plane role on a storage account,
    # and every container here is made through Azure Resource Manager.
    storage {
      data_plane_available = false
    }
  }
}

provider "azapi" {
  subscription_id = var.subscription_id
}

module "bootstrap" {
  source = "../../afk/deploy/terraform/modules/hub-bootstrap"

  location                      = "uksouth"
  bootstrap_resource_group_name = "afk-bootstrap-rg"
  hub_resource_group_name       = "afk-hub-rg"
  terraform_identity_name       = "afk-terraform"
  key_vault_name                = "afk-example-kv"
  state_account_name            = "afkexampletfstate"
  dns_zone_name                 = "afk.example.com"
  cluster_oidc_issuer_url       = var.cluster_oidc_issuer_url
  tenant_applied                = var.tenant_applied

  # The service accounts are the hub chart's (AFK-810), which may move them:
  # change them here, and in bootstrap-tenant/'s condition, and the user
  # applies.
  workload_identities = {
    openbao      = { name = "afk-example-openbao", service_accounts = ["openbao/openbao"] }
    pg_backup    = { name = "afk-example-pg-backup", service_accounts = ["afk/afk-pg"] }
    cert_manager = { name = "afk-example-cert-manager", service_accounts = ["cert-manager/cert-manager"] }
    # The restore drill's (afk/deploy/hub/restore-drill.sh): read only.
    pg_restore_drill = { name = "afk-example-pg-restore-drill", service_accounts = ["afk-restore-drill/afk-pg-drill"] }
  }
  seal_identity_keys          = ["openbao"]
  backup_identity_keys        = ["pg_backup", "openbao"]
  backup_reader_identity_keys = ["pg_restore_drill"]
  dns_identity_keys           = ["cert_manager"]

  # Each backup identity's folder (AFK-1984): afk-pg's is its serverName
  # (hub/values.yaml) with no slash, so a rebuild's example-hub-2/ is in it
  # and no other folder may start with it; OpenBao's is AFK_SNAPSHOT_PREFIX
  # (hub/hub.env). The drill reads afk-pg's.
  backup_identity_folders = {
    pg_backup        = "example-hub"
    pg_restore_drill = "example-hub"
    openbao          = "openbao-example-hub/"
  }

  backup_storage_account = {
    name                = "afkexamplebackups"
    resource_group_name = "afk-rg"
    container_name      = "pgbackups"
  }

  budget = {
    amount     = 300 # the billing account's currency: the installation's spend ceiling
    start_date = "2026-10-01T00:00:00Z"
    emails     = var.budget_emails
  }

  # Room for the always-on node and its upgrade surge, and a pool's burst.
  compute_quotas = {
    cores = 32
  }

  tags = { afk = "example" }
}

output "terraform_identity_client_id" {
  value = module.bootstrap.terraform_identity_client_id
}

output "workload_identity_client_ids" {
  value = module.bootstrap.workload_identity_client_ids
}

output "federated" {
  value = module.bootstrap.federated
}
