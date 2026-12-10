# A hub's bootstrap: everything that keeps a secret or sets the spend line,
# and the role assignments of the identities it makes. The hub's own
# Terraform job runs as the identity made here and can assign no role, so a
# landed commit to the hub root can never mint an identity and hand it the
# seal key or the backups (AFK-857).
#
# It is the deliverable half (AFK-7277): what defines a right, who may hold
# one, and the guards against afk's own identities are hub-bootstrap-tenant's,
# a person's own apply. So this module grants nothing in Microsoft Graph,
# defines no role, makes no person's grant and sets no policy, and reads
# neither the applier's identity nor azuread. It may be applied by a
# deployment identity that tenant root makes and conditions: one that assigns
# only the roles assigned here, to the identities made here.

data "azurerm_client_config" "current" {}
data "azurerm_subscription" "current" {}

locals {
  # The issuers each federated credential is made for, by suffix (AFK-13698):
  # cluster_oidc_issuer_url's under "", the name a hub first federated with,
  # and each of cluster_oidc_issuers' under its own, so a second cluster is
  # trusted beside the first and the first's credentials keep their names.
  issuers = merge(
    var.cluster_oidc_issuer_url == "" ? {} : { "" = var.cluster_oidc_issuer_url },
    { for i in var.cluster_oidc_issuers : i.suffix => i.url },
  )
  cluster_ready = length(local.issuers) > 0
  # The keys, and the assignments of hub-bootstrap-tenant's custom roles, wait
  # for that root on a fresh install (var.tenant_applied).
  keys    = var.tenant_applied
  cmk     = var.customer_managed_key && local.keys
  backups = var.backup_storage_account != null && var.tenant_applied
  # The driver's roles are the tenant root's, so they wait for it too.
  disk_csi = var.disk_csi_identity_key != null && var.volumes_resource_group_name != null && var.tenant_applied
  # One federated credential per (identity, service account, issuer), for
  # the issuers the identity names, or every one where it names none. Under
  # the issuer "" the key and name are those of before there were several.
  federations = {
    for pair in flatten([
      for key, id in var.workload_identities : [
        for sa in id.service_accounts : [
          for suffix, url in local.issuers : { key = key, sa = sa, suffix = suffix, url = url }
          if id.issuers == null || contains(coalesce(id.issuers, []), suffix)
        ]
      ]
    ]) : pair.suffix == "" ? "${pair.key}:${pair.sa}" : "${pair.key}:${pair.sa}@${pair.suffix}" => pair
  }
  zone_id = "${azurerm_resource_group.hub.id}/providers/Microsoft.Network/dnsZones/${var.dns_zone_name}"
}

# --- Resource providers the hub needs that a new subscription lacks.

resource "azurerm_resource_provider_registration" "this" {
  for_each = toset(["Microsoft.ContainerService", "Microsoft.Quota"])
  name     = each.key
}

# --- Resource groups.

resource "azurerm_resource_group" "bootstrap" {
  name     = var.bootstrap_resource_group_name
  location = var.location
  tags     = var.tags
}

resource "azurerm_resource_group" "hub" {
  name     = var.hub_resource_group_name
  location = var.location
  tags     = var.tags
}

# --- The Terraform identity, and the roles it holds: these and no others.

resource "azurerm_user_assigned_identity" "terraform" {
  name                = var.terraform_identity_name
  resource_group_name = azurerm_resource_group.bootstrap.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_role_assignment" "terraform_hub_contributor" {
  scope                = azurerm_resource_group.hub.id
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.terraform.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "terraform_state" {
  scope                = azurerm_storage_container.state.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.terraform.principal_id
  principal_type       = "ServicePrincipal"
}

# Its Graph permission (Application.ReadWrite.OwnedBy, for the app
# registrations it owns) is hub-bootstrap-tenant's grant.

resource "azurerm_federated_identity_credential" "terraform" {
  for_each  = local.issuers
  name      = each.key == "" ? "hub-terraform-job" : "hub-terraform-job-${each.key}"
  parent_id = azurerm_user_assigned_identity.terraform.id
  audience  = ["api://AzureADTokenExchange"]
  issuer    = each.value
  subject   = "system:serviceaccount:${replace(var.terraform_service_account, "/", ":")}"
}

moved {
  from = azurerm_federated_identity_credential.terraform[0]
  to   = azurerm_federated_identity_credential.terraform[""]
}

# --- The hub's workload identities: OpenBao's seal, the backups, cert-manager.

resource "azurerm_user_assigned_identity" "workload" {
  for_each            = var.workload_identities
  name                = each.value.name
  resource_group_name = azurerm_resource_group.bootstrap.name
  location            = var.location
  tags                = var.tags
}

resource "azurerm_federated_identity_credential" "workload" {
  for_each  = local.federations
  name      = each.value.suffix == "" ? replace(each.value.sa, "/", "-") : "${replace(each.value.sa, "/", "-")}-${each.value.suffix}"
  parent_id = azurerm_user_assigned_identity.workload[each.value.key].id
  audience  = ["api://AzureADTokenExchange"]
  issuer    = each.value.url
  subject   = "system:serviceaccount:${replace(each.value.sa, "/", ":")}"
}

# --- The issuer of a cluster afk runs itself (AFK-13698): its discovery
# document and JWKS on a storage account's static website, which Entra reads
# anonymously, so the identities above can trust it before the cluster comes
# up. Its URL is the website's endpoint, trailing slash included, and goes
# into cluster_oidc_issuers once the tenant root allows it. Shared keys are
# off and nothing here holds a data role on it: only the people the tenant
# root grants write its $web container, at a cluster's bring-up or when its
# signing key is turned.

resource "azurerm_storage_account" "issuer" {
  count                           = var.issuer_account_name == null ? 0 : 1
  name                            = var.issuer_account_name
  resource_group_name             = azurerm_resource_group.bootstrap.name
  location                        = var.location
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  default_to_oauth_authentication = true
  allow_nested_items_to_be_public = false
  tags                            = var.tags
}

resource "azurerm_storage_account_static_website" "issuer" {
  count              = var.issuer_account_name == null ? 0 : 1
  storage_account_id = azurerm_storage_account.issuer[0].id
  # Azure takes a website only with one of its documents named. None is
  # written: the site serves the issuer's two documents and nothing else.
  index_document = "index.html"
}

# --- The disks a cluster afk runs itself makes through Azure's disk CSI
# driver (AFK-13698): a group of their own, holding no VM and no OS disk.
# The driver's identity, a workload identity above, holds the tenant root's
# role afk disk csi there: disks and snapshots, nothing else. Attaching a
# disk is an update of the VM, so it holds afk disk csi attach on the one VM
# alone, once var.disk_csi_vm_id names it (AFK-13715).

resource "azurerm_resource_group" "volumes" {
  count    = var.volumes_resource_group_name == null ? 0 : 1
  name     = var.volumes_resource_group_name
  location = var.location
  tags     = var.tags
}

data "azurerm_role_definition" "disk_csi" {
  count = local.disk_csi ? 1 : 0
  name  = "afk disk csi (${var.volumes_resource_group_name})"
  scope = azurerm_resource_group.volumes[0].id
}

data "azurerm_role_definition" "disk_csi_attach" {
  count = local.disk_csi && var.disk_csi_vm_id != "" ? 1 : 0
  name  = "afk disk csi attach (${var.hub_resource_group_name})"
  scope = azurerm_resource_group.hub.id
}

resource "azurerm_role_assignment" "disk_csi" {
  count              = local.disk_csi ? 1 : 0
  scope              = azurerm_resource_group.volumes[0].id
  role_definition_id = data.azurerm_role_definition.disk_csi[0].id
  principal_id       = azurerm_user_assigned_identity.workload[var.disk_csi_identity_key].principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "disk_csi_attach" {
  count              = local.disk_csi && var.disk_csi_vm_id != "" ? 1 : 0
  scope              = var.disk_csi_vm_id
  role_definition_id = data.azurerm_role_definition.disk_csi_attach[0].id
  principal_id       = azurerm_user_assigned_identity.workload[var.disk_csi_identity_key].principal_id
  principal_type     = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = startswith(lower(var.disk_csi_vm_id), lower("${data.azurerm_subscription.current.id}/resourceGroups/${var.hub_resource_group_name}/providers/Microsoft.Compute/virtualMachines/"))
      error_message = "disk_csi_vm_id names a VM in the hub's group, where afk disk csi attach is assignable."
    }
  }
}

# --- People's grants (cluster admin, the vault's keys, the state) are
# hub-bootstrap-tenant's.

# --- Key Vault, holding OpenBao's seal key.

resource "azurerm_key_vault" "this" {
  name                       = var.key_vault_name
  resource_group_name        = azurerm_resource_group.bootstrap.name
  location                   = var.location
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
  soft_delete_retention_days = 90
  tags                       = var.tags
}

# A new data-plane role took a minute or two to reach Key Vault after the
# people's grant here. That grant is hub-bootstrap-tenant's now, and the
# keys wait for it by var.tenant_applied; this stays so no plan removes it.
resource "time_sleep" "vault_role" {
  create_duration = "120s"
}

resource "azurerm_key_vault_key" "seal" {
  count        = local.keys ? 1 : 0
  name         = var.seal_key_name
  key_vault_id = azurerm_key_vault.this.id
  key_type     = "RSA"
  key_size     = 3072
  key_opts     = ["wrapKey", "unwrapKey"]
  depends_on   = [time_sleep.vault_role]
}

moved {
  from = azurerm_key_vault_key.seal
  to   = azurerm_key_vault_key.seal[0]
}

resource "azurerm_role_assignment" "seal" {
  for_each             = local.keys ? toset(var.seal_identity_keys) : toset([])
  scope                = azurerm_key_vault_key.seal[0].resource_versionless_id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = azurerm_user_assigned_identity.workload[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

# --- A customer-managed key for the disks and Terraform's state (AFK-1063),
# where an installation wants its own key rather than the platform's. Off by
# default: every disk and blob is encrypted at rest under a key Microsoft
# manages either way. On, the key lives in this vault (purge protection on,
# so a deleted key can't take the disks with it), a disk encryption set
# wraps the disks' keys with it, and the state account uses it. Both role
# assignments are here, never the hub's job.

resource "azurerm_key_vault_key" "disks" {
  count        = local.cmk ? 1 : 0
  name         = "disks"
  key_vault_id = azurerm_key_vault.this.id
  key_type     = "RSA"
  key_size     = 3072
  key_opts     = ["wrapKey", "unwrapKey"]
  depends_on   = [time_sleep.vault_role]

  rotation_policy {
    automatic {
      time_before_expiry = "P30D"
    }
    expire_after         = "P2Y"
    notify_before_expiry = "P30D"
  }
}

resource "azurerm_disk_encryption_set" "this" {
  count                     = local.cmk ? 1 : 0
  name                      = "${var.hub_resource_group_name}-disks"
  resource_group_name       = azurerm_resource_group.hub.name
  location                  = var.location
  key_vault_key_id          = azurerm_key_vault_key.disks[0].versionless_id
  auto_key_rotation_enabled = true
  tags                      = var.tags

  identity {
    type = "SystemAssigned"
  }
}

resource "azurerm_role_assignment" "disks" {
  count                = local.cmk ? 1 : 0
  scope                = azurerm_key_vault_key.disks[0].resource_versionless_id
  role_definition_name = "Key Vault Crypto Service Encryption User"
  principal_id         = azurerm_disk_encryption_set.this[0].identity[0].principal_id
  principal_type       = "ServicePrincipal"
}

# AKS's own identity reads the set when it makes a node's disks.
resource "azurerm_role_assignment" "disks_reader" {
  count                = local.cmk && var.cluster_principal_id != "" ? 1 : 0
  scope                = azurerm_disk_encryption_set.this[0].id
  role_definition_name = "Reader"
  principal_id         = var.cluster_principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "state_key" {
  count                = local.cmk ? 1 : 0
  scope                = azurerm_key_vault_key.disks[0].resource_versionless_id
  role_definition_name = "Key Vault Crypto Service Encryption User"
  principal_id         = azurerm_storage_account.state.identity[0].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_storage_account_customer_managed_key" "state" {
  count              = local.cmk ? 1 : 0
  storage_account_id = azurerm_storage_account.state.id
  key_vault_id       = azurerm_key_vault.this.id
  key_name           = azurerm_key_vault_key.disks[0].name
  depends_on         = [azurerm_role_assignment.state_key]
}

# --- Terraform's state.

resource "azurerm_storage_account" "state" {
  name                            = var.state_account_name
  resource_group_name             = azurerm_resource_group.bootstrap.name
  location                        = var.location
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  default_to_oauth_authentication = true
  allow_nested_items_to_be_public = false
  tags                            = var.tags

  # Its own identity, which reads the customer-managed key where there is one.
  dynamic "identity" {
    for_each = var.customer_managed_key ? [1] : []
    content {
      type = "SystemAssigned"
    }
  }

  blob_properties {
    versioning_enabled = true
    delete_retention_policy {
      days = 30
    }
    container_delete_retention_policy {
      days = 30
    }
  }
}

resource "azurerm_storage_container" "state" {
  name                  = var.state_container_name
  storage_account_id    = azurerm_storage_account.state.id
  container_access_type = "private"
}

resource "azurerm_storage_container" "bootstrap_state" {
  name                  = var.bootstrap_state_container_name
  storage_account_id    = azurerm_storage_account.state.id
  container_access_type = "private"
}

# --- The existing backup store: locked, soft delete on, shared-key access off,
# and its container granted to the backup identities, each within its folder.

data "azurerm_storage_account" "backup" {
  count               = var.backup_storage_account == null ? 0 : 1
  name                = var.backup_storage_account.name
  resource_group_name = var.backup_storage_account.resource_group_name
}

resource "azapi_update_resource" "backup_soft_delete" {
  count     = var.backup_storage_account == null ? 0 : 1
  type      = "Microsoft.Storage/storageAccounts/blobServices@2023-05-01"
  name      = "default"
  parent_id = data.azurerm_storage_account.backup[0].id
  body = {
    properties = {
      deleteRetentionPolicy          = { enabled = true, days = 30 }
      containerDeleteRetentionPolicy = { enabled = true, days = 30 }
    }
  }
}

# Shared Key and every SAS signed with the account key bypass the conditions
# below (AFK-4438), so the account answers Entra ID alone.
resource "azapi_update_resource" "backup_shared_key" {
  count       = var.backup_storage_account == null ? 0 : 1
  type        = "Microsoft.Storage/storageAccounts@2023-05-01"
  resource_id = data.azurerm_storage_account.backup[0].id
  body = {
    properties = {
      allowSharedKeyAccess = false
    }
  }
}

# What the backup writers hold (AFK-4438) is the role afk backup writer,
# which hub-bootstrap-tenant defines at the backup account's group: blob
# actions bound by the conditions below, and the batch's containers/write.
# Defining it is a person's; assigning it to the backup identities is here.
data "azurerm_role_definition" "backup_writer" {
  count = local.backups ? 1 : 0
  name  = "afk backup writer (${var.backup_storage_account.name})"
  scope = "${data.azurerm_subscription.current.id}/resourceGroups/${var.backup_storage_account.resource_group_name}"
}

# The role's id is the one Azure answers for it, as the assignments were
# made with before the split: looked up by name, role_definition_id is a
# whole resource id too, never a GUID to build one from.
#
# Each writer's condition is set as Azure makes the assignment, so it never
# holds blob reach outside its folder. Changing either replaces the
# assignment, which the lock below makes way for.
resource "azurerm_role_assignment" "backup" {
  for_each           = local.backups ? toset(var.backup_identity_keys) : toset([])
  scope              = "${data.azurerm_storage_account.backup[0].id}/blobServices/default/containers/${var.backup_storage_account.container_name}"
  role_definition_id = data.azurerm_role_definition.backup_writer[0].id
  principal_id       = azurerm_user_assigned_identity.workload[each.key].principal_id
  principal_type     = "ServicePrincipal"
  condition          = local.backup_write_condition[each.key]
  condition_version  = "2.0"
}

# A restore drill reads the backups with an identity of its own (AFK-1960),
# never the archiver's, which can write them.
resource "azurerm_role_assignment" "backup_reader" {
  for_each             = var.backup_storage_account == null ? toset([]) : toset(var.backup_reader_identity_keys)
  scope                = "${data.azurerm_storage_account.backup[0].id}/blobServices/default/containers/${var.backup_storage_account.container_name}"
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = azurerm_user_assigned_identity.workload[each.key].principal_id
  principal_type       = "ServicePrincipal"

  lifecycle {
    ignore_changes = [condition, condition_version]
  }
}

# Each backup identity reaches only its own folder (AFK-1984): the container
# holds other afk-pgs' backups and other OpenBaos' snapshots beside it. A
# condition (Azure ABAC) on its assignment refuses a blob read, list, write or
# delete outside the folder; barman-cloud and OpenBao's snapshot job list only
# with a prefix inside it, and a list with no prefix is refused. It binds
# blob actions alone, so the writers' role holds no container action but
# the batch's (AFK-4438).
#
# The drill's condition goes onto its assignment in place, through azapi,
# as AFK-1984 first set it: azurerm 4.x would replace the assignment to
# change it. A condition Azure refuses leaves the assignment as it was.
locals {
  blob_actions = "Microsoft.Storage/storageAccounts/blobServices/containers/blobs"
  # Reading a blob, and listing blobs, under the folder.
  backup_read_condition = {
    for key, folder in var.backup_identity_folders : key => trimspace(<<-EOT
      (
       (
        !(ActionMatches{'${local.blob_actions}/read'} AND NOT SubOperationMatches{'Blob.List'})
       )
       OR
       (
        @Resource[${local.blob_actions}:path] StringStartsWith '${folder}'
       )
      )
      AND
      (
       (
        !(ActionMatches{'${local.blob_actions}/read'} AND SubOperationMatches{'Blob.List'})
       )
       OR
       (
        @Request[${local.blob_actions}:prefix] StringStartsWith '${folder}'
       )
      )
    EOT
    )
  }
  # And writing, appending, moving and deleting one there.
  backup_write_condition = {
    for key, folder in var.backup_identity_folders : key => trimspace(<<-EOT
      ${local.backup_read_condition[key]}
      AND
      (
       (
        !(ActionMatches{'${local.blob_actions}/write'})
        AND
        !(ActionMatches{'${local.blob_actions}/add/action'})
        AND
        !(ActionMatches{'${local.blob_actions}/delete'})
        AND
        !(ActionMatches{'${local.blob_actions}/move/action'})
       )
       OR
       (
        @Resource[${local.blob_actions}:path] StringStartsWith '${folder}'
       )
      )
    EOT
    )
  }
  backup_conditions = {
    for key, a in azurerm_role_assignment.backup_reader : key => { id = a.id, condition = local.backup_read_condition[key] }
  }
}

resource "azapi_update_resource" "backup_condition" {
  for_each    = local.backup_conditions
  type        = "Microsoft.Authorization/roleAssignments@2022-04-01"
  resource_id = each.value.id
  body = {
    properties = {
      condition        = each.value.condition
      conditionVersion = "2.0"
    }
  }
}

# --- cert-manager's DNS-01, on the zone the hub root makes.

resource "azurerm_role_assignment" "dns" {
  for_each             = local.cluster_ready ? toset(var.dns_identity_keys) : toset([])
  scope                = local.zone_id
  role_definition_name = "DNS Zone Contributor"
  principal_id         = azurerm_user_assigned_identity.workload[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Guards, which hold through every apply of the hub root.

resource "azurerm_management_lock" "vault" {
  name       = "afk-cannot-delete"
  scope      = azurerm_key_vault.this.id
  lock_level = "CanNotDelete"
  notes      = "OpenBao's seal key. Removing this is the bootstrap's, by a person."
}

resource "azurerm_management_lock" "state" {
  name       = "afk-cannot-delete"
  scope      = azurerm_storage_account.state.id
  lock_level = "CanNotDelete"
  notes      = "Terraform's state. Removing this is the bootstrap's, by a person."
}

resource "azurerm_management_lock" "issuer" {
  count      = var.issuer_account_name == null ? 0 : 1
  name       = "afk-cannot-delete"
  scope      = azurerm_storage_account.issuer[0].id
  lock_level = "CanNotDelete"
  notes      = "A cluster's service-account issuer. Removing this is the bootstrap's, by a person."
}

# The lock refuses deleting any role assignment under the account, so an
# assignment there is replaced inside it (AFK-4438): when one is, the lock
# is replaced too, and since it depends on them Terraform deletes it first
# and puts it back last, in the same apply. That holds only with Terraform's
# default destroy-before-create: with create_before_destroy the new lock
# would refuse the old assignments' delete. azurerm's delete of the lock
# returns once Azure has read it gone 12 times in a row, 10 s apart. It
# waits for the writers' assignments, so for the tenant root on a fresh
# install: Terraform can't replace it on assignments that don't exist yet.
resource "azurerm_management_lock" "backup" {
  count      = local.backups ? 1 : 0
  name       = "afk-cannot-delete"
  scope      = data.azurerm_storage_account.backup[0].id
  lock_level = "CanNotDelete"
  notes      = "afk-pg's and OpenBao's backups. Removing this is the bootstrap's, by a person."

  depends_on = [azurerm_role_assignment.backup, azurerm_role_assignment.backup_reader]
  lifecycle {
    replace_triggered_by = [azurerm_role_assignment.backup, azurerm_role_assignment.backup_reader]
  }
}

# The deny on AKS local accounts is hub-bootstrap-tenant's: a guard against
# afk's own identities, which no delivery may lift.

# --- The spend line: an alert to people, which stops nothing. Scoped to the
# subscription, because AKS bills its nodes in its own MC_ group.

resource "azurerm_consumption_budget_subscription" "this" {
  name            = "afk-monthly"
  subscription_id = data.azurerm_subscription.current.id
  amount          = var.budget.amount
  time_grain      = "Monthly"

  time_period {
    start_date = var.budget.start_date
  }

  dynamic "notification" {
    for_each = { "Actual-50" = ["Actual", 50], "Actual-80" = ["Actual", 80], "Actual-100" = ["Actual", 100], "Forecasted-100" = ["Forecasted", 100] }
    content {
      enabled        = true
      operator       = "GreaterThanOrEqualTo"
      threshold_type = notification.value[0]
      threshold      = notification.value[1]
      contact_emails = var.budget.emails
    }
  }
}

# --- vCPU quotas in the region. Every quota already exists at its default,
# so this raises it in place rather than creating it. A request Azure can't
# grant outright fails the apply with its reason; the rest of the bootstrap
# stands.

resource "azapi_update_resource" "quota" {
  for_each  = var.compute_quotas
  type      = "Microsoft.Quota/quotas@2023-02-01"
  name      = each.key
  parent_id = "${data.azurerm_subscription.current.id}/providers/Microsoft.Compute/locations/${var.location}"
  body = {
    properties = {
      limit = { limitObjectType = "LimitValue", value = each.value }
      name  = { value = each.key }
    }
  }
  depends_on = [azurerm_resource_provider_registration.this]
}
