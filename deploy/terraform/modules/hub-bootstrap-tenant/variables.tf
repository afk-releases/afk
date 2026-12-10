variable "location" {
  description = "Azure region for the deployment identity."
  type        = string
}

variable "bootstrap_resource_group_name" {
  description = "hub-bootstrap's own group, which holds the Terraform identity, the Key Vault and the state account. The deployment identity is made there too."
  type        = string
}

variable "hub_resource_group_name" {
  description = "The group the hub's Terraform job builds in: the people's cluster admin grant and the deny on AKS local accounts are scoped to it."
  type        = string
}

variable "terraform_identity_name" {
  description = "The managed identity the hub's Terraform job runs as (hub-bootstrap's), which gets Graph's Application.ReadWrite.OwnedBy here."
  type        = string
}

variable "key_vault_name" {
  description = "hub-bootstrap's Key Vault, in the bootstrap group: the people get Key Vault Crypto Officer on it."
  type        = string
}

variable "state_account_name" {
  description = "hub-bootstrap's Terraform state account, in the bootstrap group: the people get Storage Blob Data Contributor on it."
  type        = string
}

variable "admin_object_ids" {
  description = "Entra object ids of the people who apply this root and administer the cluster: AKS RBAC Cluster Admin on the hub's group, Key Vault Crypto Officer on the vault, and Blob Data Contributor on the state account. Fixed principals, never whoever applies."
  type        = list(string)
}

variable "deployment_identity_name" {
  description = "The managed identity hub-bootstrap is delivered as. Its two custom roles are named after it: <name>-locks and <name>-sandbox-policy."
  type        = string
  default     = "afk-bootstrap"
}

variable "deployment_service_account" {
  description = "The service account, \"namespace/name\", that hub-bootstrap's job runs as: the only subject the deployment identity federates to."
  type        = string
  default     = "afk-bootstrap/terraform"
}

variable "cluster_oidc_issuer_url" {
  description = "The OIDC issuer of the cluster the job runs on. Empty until the hub root makes the cluster: the deployment identity's federated credential waits for it."
  type        = string
  default     = ""
}

variable "cluster_oidc_issuers" {
  description = "More clusters the job runs on, as hub-bootstrap's cluster_oidc_issuers names them (AFK-13698): the deployment identity trusts each beside cluster_oidc_issuer_url's, with the same subject, its credential named with \"-<suffix>\". Each must be one of allowed_issuers."
  type = list(object({
    url    = string
    suffix = string
  }))
  default = []

  validation {
    condition = (
      length(distinct([for i in var.cluster_oidc_issuers : i.suffix])) == length(var.cluster_oidc_issuers) &&
      alltrue([for i in var.cluster_oidc_issuers : can(regex("^[a-z0-9][a-z0-9-]{0,15}$", i.suffix)) && startswith(i.url, "https://")])
    )
    error_message = "Each issuer has an https URL and a suffix of its own: lower-case letters, digits and -, at most 16."
  }
}

variable "issuer_account_name" {
  description = "hub-bootstrap's issuer_account_name, in the bootstrap group: the people get Storage Blob Data Contributor on its $web container, and they alone write the issuer's documents. Null for none."
  type        = string
  default     = null
}

variable "disk_csi" {
  description = "Defines the roles hub-bootstrap gives Azure's disk CSI driver on a cluster afk runs itself (AFK-13698): afk disk csi at the volumes' group (hub-bootstrap's volumes_resource_group_name, which must exist), and afk disk csi attach at the hub's group, for the one VM. The driver's identity goes in assigned_principal_ids. Null for none."
  type = object({
    volumes_resource_group_name = string
  })
  default = null
}

variable "other_subscription_ids" {
  description = "Subscriptions besides this root's own that hub-bootstrap works in: the deployment identity gets Contributor, its conditioned Role Based Access Control Administrator and the locks role on each."
  type        = list(string)
  default     = []
}

variable "policy_subscription_ids" {
  description = "Subscriptions where hub-bootstrap keeps policies of its own (a sandbox's guards): the deployment identity gets the policy role, of assignments and definitions alone, there and nowhere else."
  type        = list(string)
  default     = []
}

variable "key_vault_ids" {
  description = "The Key Vaults whose keys hub-bootstrap makes and rotates: the deployment identity gets Key Vault Crypto Officer on each."
  type        = list(string)
  default     = []
}

variable "assigned_roles" {
  description = "The built-in roles hub-bootstrap assigns, by name: the condition lets the deployment identity assign and remove these (and this module's custom roles, and assigned_role_definition_ids) and no others. Never a role that grants: Owner, User Access Administrator, Role Based Access Control Administrator or Key Vault Crypto Officer."
  type        = list(string)
  default = [
    "Contributor",
    "Azure Kubernetes Service RBAC Cluster Admin",
    "Storage Blob Data Contributor",
    "Storage Blob Data Reader",
    "Key Vault Crypto User",
    "Key Vault Crypto Service Encryption User",
    "Reader",
    "DNS Zone Contributor",
  ]
}

variable "assigned_role_definition_ids" {
  description = "Custom roles the root defines beside this module's, by their GUID, which hub-bootstrap also assigns."
  type        = list(string)
  default     = []
}

variable "assigned_principal_ids" {
  description = "The principals hub-bootstrap assigns roles to: its identities' principal ids, and any system identity it grants. The condition allows no other, and never the deployment identity itself."
  type        = list(string)
}

variable "management_group_id" {
  description = "The tenant's root management group, \"/providers/Microsoft.Management/managementGroups/<tenant id>\": where the Deny on outside issuers is defined and assigned."
  type        = string
}

variable "allowed_issuers" {
  description = "The OIDC issuers of afk's own clusters: a managed identity's federated credential anywhere in the tenant may name these and no other. Empty until the hub root makes the cluster, and the Deny is assigned once it isn't."
  type        = list(string)
  default     = []
}

variable "backup_storage_account" {
  description = "The existing storage account the hub's backups go to, as hub-bootstrap names it: the role afk backup writer is defined at its group. Null for none."
  type = object({
    name                = string
    resource_group_name = string
    container_name      = string
  })
  default = null
}

variable "tags" {
  type    = map(string)
  default = {}
}
