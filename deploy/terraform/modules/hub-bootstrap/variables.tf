variable "location" {
  description = "Azure region for both resource groups and everything in them."
  type        = string
}

variable "bootstrap_resource_group_name" {
  description = "The bootstrap's own group: identities that hold roles, the Key Vault and the state account. The Terraform identity has no role here."
  type        = string
}

variable "hub_resource_group_name" {
  description = "The group the hub's Terraform job builds in (the cluster, its pools, the zone). Made here so roles can be scoped to it before anything is in it."
  type        = string
}

variable "terraform_identity_name" {
  description = "The managed identity the hub's Terraform job runs as."
  type        = string
}

variable "key_vault_name" {
  description = "Holds OpenBao's seal key."
  type        = string
}

variable "seal_key_name" {
  description = "The Key Vault key OpenBao auto-unseals with."
  type        = string
  default     = "openbao-seal"
}

variable "state_account_name" {
  description = "Storage account for Terraform state. Shared-key access is off, so every reader signs in with Entra."
  type        = string
}

variable "state_container_name" {
  description = "The container the hub root's state lives in. The Terraform identity may read and write it, and nothing else in the account."
  type        = string
  default     = "tfstate"
}

variable "bootstrap_state_container_name" {
  description = "The container the bootstrap's own state lives in, which the Terraform identity can't reach."
  type        = string
  default     = "bootstrap"
}

variable "tenant_applied" {
  description = "Whether hub-bootstrap-tenant has been applied for this hub. False only for a fresh install's first apply of this module, by a person, before that root exists: it leaves out the keys, which need that root's Key Vault Crypto Officer grants on the vault, and the backup writers' assignments, whose role that root defines. Then the tenant root, then this again with it true (AFK-7277)."
  type        = bool
  default     = true
}

variable "workload_identities" {
  description = "Managed identities the hub's workloads federate to, keyed by a short name. Each names the Kubernetes service accounts that may use it."
  type = map(object({
    name             = string
    service_accounts = list(string) # "namespace/name"
  }))
}

variable "terraform_service_account" {
  description = "The hub's Terraform job's service account, \"namespace/name\": the only subject afk-terraform federates to."
  type        = string
  default     = "afk-terraform/terraform"
}

variable "cluster_oidc_issuer_url" {
  description = "The AKS cluster's OIDC issuer. Empty until the hub root's first apply makes the cluster: every federated credential, and the DNS role on the zone, wait for it."
  type        = string
  default     = ""
}

variable "dns_zone_name" {
  description = "The zone the hub root makes in the hub's group. cert-manager's identity gets DNS Zone Contributor on it once the cluster exists."
  type        = string
}

variable "backup_storage_account" {
  description = "An existing storage account the hub's backups go to, which this root locks and whose container it grants to the backup identities. Null for none."
  type = object({
    name                = string
    resource_group_name = string
    container_name      = string
  })
  default = null
}

variable "backup_identity_keys" {
  description = "Keys of workload_identities that write the backups: the role afk backup writer on the backup container, within their folder (backup_identity_folders), which can't delete the container."
  type        = list(string)
  default     = []
}

variable "backup_reader_identity_keys" {
  description = "Keys of workload_identities that get Storage Blob Data Reader on the backup container, within their folder (backup_identity_folders): a restore drill's, which reads the backups and can't write them."
  type        = list(string)
  default     = []
}

variable "backup_identity_folders" {
  description = "The folder each backup and reader identity is confined to in the backup container, by its key: a blob name prefix. afk-pg's is its serverName with no slash (\"example-hub\"), so a rebuild's example-hub-2/ is in it too, and no other folder may start with it; OpenBao's is its snapshot prefix (\"openbao-example-hub/\"). A condition on the identity's role assignment refuses every read, list, write and delete outside it. Every key of backup_identity_keys and backup_reader_identity_keys needs one."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([
      for key in concat(var.backup_identity_keys, var.backup_reader_identity_keys) :
      can(regex("^[A-Za-z0-9._-][A-Za-z0-9._/-]*$", lookup(var.backup_identity_folders, key, "")))
    ])
    error_message = "Every key of backup_identity_keys and backup_reader_identity_keys needs a folder in backup_identity_folders: a blob name prefix of letters, digits and . _ - /, not starting with /."
  }
}

variable "seal_identity_keys" {
  description = "Keys of workload_identities that get Key Vault Crypto User on the seal key."
  type        = list(string)
  default     = []
}

variable "dns_identity_keys" {
  description = "Keys of workload_identities that get DNS Zone Contributor on the zone."
  type        = list(string)
  default     = []
}

variable "budget" {
  description = "The subscription's monthly budget, in the billing account's currency. It emails and stops nothing."
  type = object({
    amount     = number
    start_date = string # the first of a month, RFC 3339
    emails     = list(string)
  })
}

variable "compute_quotas" {
  description = "vCPU quotas to request in this region, by Microsoft.Compute quota name (e.g. cores, lowPriorityCores, StandardEpsv6Family). Quota is not spend: the pools' maximum node counts keep spend under the budget."
  type        = map(number)
  default     = {}
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "customer_managed_key" {
  description = "Encrypt the disks and Terraform's state under a key in this vault rather than the platform's (AFK-1063). The hub root then passes disk_encryption_set_id on."
  type        = bool
  default     = false
}

variable "cluster_principal_id" {
  description = "The AKS cluster's own identity, from the hub root's output once it exists: it reads the disk encryption set. Only with customer_managed_key."
  type        = string
  default     = ""
}
