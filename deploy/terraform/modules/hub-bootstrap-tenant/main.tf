# A hub's tenant bootstrap (AFK-7277): what defines a right, who may hold
# one, and the guards against afk's own identities, applied only by a person.
# hub-bootstrap, the rest of the bootstrap, may then be delivered by the
# deployment identity made here, which holds no more than this grants it:
#
# - Contributor on each subscription the bootstrap works in;
# - Role Based Access Control Administrator there, conditioned on writes and
#   deletes alike, so it assigns or removes only the roles hub-bootstrap
#   assigns (var.assigned_roles and this module's custom roles), only as
#   principalType ServicePrincipal, and only to the identities hub-bootstrap
#   names (var.assigned_principal_ids), never itself, a person, a group or a
#   guest;
# - a role of locks alone, on each subscription;
# - a role of policy assignments and definitions alone, on the subscriptions
#   var.policy_subscription_ids names and no other, never one that carries
#   policyExemptions/write;
# - Key Vault Crypto Officer on the vaults whose keys hub-bootstrap makes.
#
# It holds no roleDefinitions/write and no policyExemptions/write anywhere,
# and no data-plane role on any storage account. A Deny at the tenant's root
# management group, where it holds nothing, refuses a federated credential
# whose issuer isn't one of var.allowed_issuers: Contributor carries
# federatedIdentityCredentials/write, and that Deny bounds the issuers it can
# write, though not the subjects, which a delivery's review reads.
#
# Adding a role or an identity to the condition, a custom role, a person's
# grant, a Graph grant or a guard is a change here, a person's apply.

data "azurerm_client_config" "current" {}
data "azurerm_subscription" "current" {}

locals {
  subscription_ids = toset(concat([data.azurerm_subscription.current.id], [for s in var.other_subscription_ids : "/subscriptions/${s}"]))
  policy_scopes    = toset([for s in var.policy_subscription_ids : "/subscriptions/${s}"])
  hub_group_id     = "${data.azurerm_subscription.current.id}/resourceGroups/${var.hub_resource_group_name}"
}

# --- The deployment identity, federated to one service account alone.

resource "azurerm_user_assigned_identity" "deployment" {
  name                = var.deployment_identity_name
  resource_group_name = var.bootstrap_resource_group_name
  location            = var.location
  tags                = var.tags
}

# It waits for the cluster's issuer, as hub-bootstrap's federations do: on a
# fresh install this root runs once before the hub root makes the cluster.
# Where the job runs on a second cluster too, it trusts each issuer, by
# suffix as hub-bootstrap names them (AFK-13698).
locals {
  issuers = merge(
    var.cluster_oidc_issuer_url == "" ? {} : { "" = var.cluster_oidc_issuer_url },
    { for i in var.cluster_oidc_issuers : i.suffix => i.url },
  )
}

resource "azurerm_federated_identity_credential" "deployment" {
  for_each                  = local.issuers
  name                      = each.key == "" ? replace(var.deployment_service_account, "/", "-") : "${replace(var.deployment_service_account, "/", "-")}-${each.key}"
  user_assigned_identity_id = azurerm_user_assigned_identity.deployment.id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = each.value
  subject                   = "system:serviceaccount:${replace(var.deployment_service_account, "/", ":")}"
}

moved {
  from = azurerm_federated_identity_credential.deployment[0]
  to   = azurerm_federated_identity_credential.deployment[""]
}

# --- The roles it assigns, by id, for its condition.

data "azurerm_role_definition" "assigned" {
  for_each = toset(var.assigned_roles)
  name     = each.key
  scope    = data.azurerm_subscription.current.id
}

# Roles that grant: never among those it assigns.
data "azurerm_role_definition" "granting" {
  for_each = toset(["Owner", "User Access Administrator", "Role Based Access Control Administrator", "Key Vault Crypto Officer"])
  name     = each.key
  scope    = data.azurerm_subscription.current.id
}

locals {
  # Each role by its GUID alone, the last segment of its id: looked up by
  # name, a role definition's role_definition_id is its whole resource id,
  # and the condition's GuidEquals takes GUIDs.
  assigned_role_ids = sort(distinct([for id in concat(
    [for r in data.azurerm_role_definition.assigned : r.role_definition_id],
    [for r in azurerm_role_definition.backup_writer : r.role_definition_id],
    [for r in azurerm_role_definition.disk_csi : r.role_definition_id],
    [for r in azurerm_role_definition.disk_csi_attach : r.role_definition_id],
    var.assigned_role_definition_ids,
  ) : reverse(split("/", id))[0]]))
  assigned_principals = sort(distinct(var.assigned_principal_ids))
  # Request, for a write; Resource, the assignment as it stands, for a delete.
  assign_terms = { for side in ["Request", "Resource"] : side => trimspace(<<-EOT
    @${side}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${join(", ", local.assigned_role_ids)}}
     AND
     @${side}[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}
     AND
     @${side}[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${join(", ", local.assigned_principals)}}
  EOT
  ) }
  assign_condition = trimspace(<<-EOT
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
     )
     OR
     (
      ${local.assign_terms["Request"]}
     )
    )
    AND
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})
     )
     OR
     (
      ${local.assign_terms["Resource"]}
     )
    )
  EOT
  )
}

# --- What it holds: these and no others.

resource "azurerm_role_assignment" "deployment_contributor" {
  for_each             = local.subscription_ids
  scope                = each.key
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.deployment.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "deployment_assign" {
  for_each             = local.subscription_ids
  scope                = each.key
  role_definition_name = "Role Based Access Control Administrator"
  principal_id         = azurerm_user_assigned_identity.deployment.principal_id
  principal_type       = "ServicePrincipal"
  condition            = local.assign_condition
  condition_version    = "2.0"

  lifecycle {
    precondition {
      condition     = !contains(local.assigned_principals, azurerm_user_assigned_identity.deployment.principal_id)
      error_message = "The deployment identity can't be among the principals it may assign roles to."
    }
    precondition {
      condition = length(setintersection(toset(local.assigned_role_ids), toset([
        for r in data.azurerm_role_definition.granting : reverse(split("/", r.role_definition_id))[0]
      ]))) == 0
      error_message = "The deployment identity may never assign Owner, User Access Administrator, Role Based Access Control Administrator or Key Vault Crypto Officer."
    }
  }
}

# Locks alone: lifting one is what a delivery may do, on a person's approval.
resource "azurerm_role_definition" "locks" {
  name        = "${var.deployment_identity_name}-locks"
  scope       = data.azurerm_subscription.current.id
  description = "afk's bootstrap deployment identity: management locks, and nothing else (AFK-7277)."

  permissions {
    actions = ["Microsoft.Authorization/locks/*"]
  }

  assignable_scopes = sort(tolist(local.subscription_ids))
}

# Azure reads a custom role's id back under the subscription it is assigned
# in, not the one it is defined at, and the provider replaces an assignment
# whose id reads differently: so each names its own subscription.
resource "azurerm_role_assignment" "deployment_locks" {
  for_each           = local.subscription_ids
  scope              = each.key
  role_definition_id = "${each.key}/providers/Microsoft.Authorization/roleDefinitions/${azurerm_role_definition.locks.role_definition_id}"
  principal_id       = azurerm_user_assigned_identity.deployment.principal_id
  principal_type     = "ServicePrincipal"
}

# Policy assignments and definitions alone, where its own guards live, never
# exemptions: an exemption could take a subscription out of the Deny below.
resource "azurerm_role_definition" "policy" {
  count       = length(local.policy_scopes) > 0 ? 1 : 0
  name        = "${var.deployment_identity_name}-sandbox-policy"
  scope       = sort(tolist(local.policy_scopes))[0]
  description = "afk's bootstrap deployment identity: policy assignments and definitions where its own guards are, and no exemptions (AFK-7277)."

  permissions {
    actions = [
      "Microsoft.Authorization/policyAssignments/read",
      "Microsoft.Authorization/policyAssignments/write",
      "Microsoft.Authorization/policyAssignments/delete",
      "Microsoft.Authorization/policyDefinitions/read",
      "Microsoft.Authorization/policyDefinitions/write",
      "Microsoft.Authorization/policyDefinitions/delete",
    ]
  }

  assignable_scopes = sort(tolist(local.policy_scopes))
}

resource "azurerm_role_assignment" "deployment_policy" {
  for_each           = local.policy_scopes
  scope              = each.key
  role_definition_id = "${each.key}/providers/Microsoft.Authorization/roleDefinitions/${azurerm_role_definition.policy[0].role_definition_id}"
  principal_id       = azurerm_user_assigned_identity.deployment.principal_id
  principal_type     = "ServicePrincipal"
}

# The keys hub-bootstrap makes and rotates.
resource "azurerm_role_assignment" "deployment_keys" {
  for_each             = toset(var.key_vault_ids)
  scope                = each.key
  role_definition_name = "Key Vault Crypto Officer"
  principal_id         = azurerm_user_assigned_identity.deployment.principal_id
  principal_type       = "ServicePrincipal"
}

# --- The Deny on outside issuers, at the tenant's root management group,
# where the deployment identity holds no right: a policy right at a
# subscription could delete an assignment made there.

resource "azurerm_policy_definition" "federation_issuers" {
  name                = "afk-federation-issuers"
  display_name        = "afk: federated credentials only from afk's own clusters"
  description         = "Refuses a managed identity's federated credential whose issuer isn't one of afk's own clusters (AFK-7277). Lifting it is the tenant bootstrap's, by a person."
  policy_type         = "Custom"
  mode                = "All"
  management_group_id = var.management_group_id
  parameters = jsonencode({
    allowedIssuers = { type = "Array" }
  })
  policy_rule = jsonencode({
    if = {
      allOf = [
        { field = "type", equals = "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials" },
        { field = "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/issuer", notIn = "[parameters('allowedIssuers')]" },
      ]
    }
    then = { effect = "deny" }
  })
}

# Assigned once there is an issuer to allow: with none, it would refuse
# every federated credential in the tenant.
resource "azurerm_management_group_policy_assignment" "federation_issuers" {
  count                = length(var.allowed_issuers) > 0 ? 1 : 0
  name                 = "afk-federation-issuers"
  display_name         = "afk: federated credentials only from afk's own clusters"
  management_group_id  = var.management_group_id
  policy_definition_id = azurerm_policy_definition.federation_issuers.id
  parameters           = jsonencode({ allowedIssuers = { value = sort(distinct(var.allowed_issuers)) } })

  lifecycle {
    precondition {
      condition     = alltrue([for url in values(local.issuers) : contains(var.allowed_issuers, url)])
      error_message = "Each cluster the deployment identity federates to must be one of allowed_issuers."
    }
  }
}

# --- The issuer website's shared keys, held off by a Deny at the root
# management group too (AFK-13698): afk-bootstrap federates to the issuer
# and holds Contributor and locks where the account is, so it could
# otherwise turn shared keys back on, or delete the account and make it
# again with them on, and rewrite the JWKS with a key. The Deny refuses the
# account, on create and on update, with allowSharedKeyAccess anything but
# false, a field left out included.

resource "azurerm_policy_definition" "issuer_shared_keys" {
  count               = var.issuer_account_name == null ? 0 : 1
  name                = "afk-issuer-no-shared-keys"
  display_name        = "afk: the issuer website's account takes no shared key"
  description         = "Refuses ${var.issuer_account_name}, a cluster's service-account issuer, with shared-key access anything but off (AFK-13698). Lifting it is the tenant bootstrap's, by a person."
  policy_type         = "Custom"
  mode                = "Indexed"
  management_group_id = var.management_group_id
  policy_rule = jsonencode({
    if = {
      allOf = [
        { field = "type", equals = "Microsoft.Storage/storageAccounts" },
        { field = "name", equals = var.issuer_account_name },
        { field = "Microsoft.Storage/storageAccounts/allowSharedKeyAccess", notEquals = false },
      ]
    }
    then = { effect = "deny" }
  })
}

resource "azurerm_management_group_policy_assignment" "issuer_shared_keys" {
  count                = var.issuer_account_name == null ? 0 : 1
  name                 = "afk-issuer-no-keys"
  display_name         = "afk: the issuer website's account takes no shared key"
  management_group_id  = var.management_group_id
  policy_definition_id = azurerm_policy_definition.issuer_shared_keys[0].id
}

# --- The issuer website's account, never deleted (AFK-13824): afk-bootstrap
# holds locks where the account is, so it could lift afk-cannot-delete and
# delete it, and an account name is global, so anyone could then make one by
# that name and serve a JWKS of their own on the same endpoint. A denyAction
# at the root management group refuses the delete, and the bootstrap group's
# delete, which would take the account with it.

resource "azurerm_policy_definition" "issuer_no_delete" {
  count               = var.issuer_account_name == null ? 0 : 1
  name                = "afk-issuer-no-delete"
  display_name        = "afk: the issuer website's account is never deleted"
  description         = "Refuses deleting ${var.issuer_account_name}, a cluster's service-account issuer, or the group it is in (AFK-13824). Lifting it is the tenant bootstrap's, by a person."
  policy_type         = "Custom"
  mode                = "Indexed"
  management_group_id = var.management_group_id
  policy_rule = jsonencode({
    if = {
      allOf = [
        { field = "type", equals = "Microsoft.Storage/storageAccounts" },
        { field = "name", equals = var.issuer_account_name },
      ]
    }
    then = {
      effect = "denyAction"
      details = {
        actionNames      = ["delete"]
        cascadeBehaviors = { resourceGroup = "deny" }
      }
    }
  })
}

resource "azurerm_management_group_policy_assignment" "issuer_no_delete" {
  count                = var.issuer_account_name == null ? 0 : 1
  name                 = "afk-issuer-no-delete"
  display_name         = "afk: the issuer website's account is never deleted"
  management_group_id  = var.management_group_id
  policy_definition_id = azurerm_policy_definition.issuer_no_delete[0].id
}

# --- Graph: the hub's Terraform identity manages only the app registrations
# it owns (the hub's sign-in). No consent grants, no user or group
# assignments.

data "azuread_application_published_app_ids" "well_known" {}

data "azuread_service_principal" "msgraph" {
  client_id = data.azuread_application_published_app_ids.well_known.result["MicrosoftGraph"]
}

data "azurerm_user_assigned_identity" "terraform" {
  name                = var.terraform_identity_name
  resource_group_name = var.bootstrap_resource_group_name
}

resource "azuread_app_role_assignment" "terraform_owned_apps" {
  app_role_id         = data.azuread_service_principal.msgraph.app_role_ids["Application.ReadWrite.OwnedBy"]
  principal_object_id = data.azurerm_user_assigned_identity.terraform.principal_id
  resource_object_id  = data.azuread_service_principal.msgraph.object_id
}

# --- People: cluster admin through Entra, the vault's keys, the state, each
# to the fixed principals var.admin_object_ids names.

data "azurerm_key_vault" "hub" {
  name                = var.key_vault_name
  resource_group_name = var.bootstrap_resource_group_name
}

data "azurerm_storage_account" "state" {
  name                = var.state_account_name
  resource_group_name = var.bootstrap_resource_group_name
}

resource "azurerm_role_assignment" "admin_cluster" {
  for_each             = toset(var.admin_object_ids)
  scope                = local.hub_group_id
  role_definition_name = "Azure Kubernetes Service RBAC Cluster Admin"
  principal_id         = each.key
}

resource "azurerm_role_assignment" "admin_vault" {
  for_each             = toset(var.admin_object_ids)
  scope                = data.azurerm_key_vault.hub.id
  role_definition_name = "Key Vault Crypto Officer"
  principal_id         = each.key
}

resource "azurerm_role_assignment" "admin_state" {
  for_each             = toset(var.admin_object_ids)
  scope                = data.azurerm_storage_account.state.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = each.key
}

# The issuer website's documents (AFK-13698): only these people write them,
# at a cluster's bring-up or when its signing key is turned. Nothing of
# afk's holds a data role on the account.
data "azurerm_storage_account" "issuer" {
  count               = var.issuer_account_name == null ? 0 : 1
  name                = var.issuer_account_name
  resource_group_name = var.bootstrap_resource_group_name
}

# The Deny on shared keys judges only creates and updates, and hub-bootstrap
# makes the account before it is assigned, so the apply reads the account
# as it is and stops where its shared keys are anything but off (AFK-13824).
# azurerm's data source doesn't give allowSharedKeyAccess; azapi reads it.
data "azapi_resource" "issuer" {
  count                  = var.issuer_account_name == null ? 0 : 1
  type                   = "Microsoft.Storage/storageAccounts@2023-05-01"
  resource_id            = data.azurerm_storage_account.issuer[0].id
  response_export_values = ["properties.allowSharedKeyAccess"]

  lifecycle {
    postcondition {
      condition     = try(self.output.properties.allowSharedKeyAccess, null) == false
      error_message = "The issuer's account has shared-key access on, or not set off: turn it off (allowSharedKeyAccess false) before this apply."
    }
  }
}

resource "azurerm_role_assignment" "admin_issuer" {
  for_each             = var.issuer_account_name == null ? toset([]) : toset(var.admin_object_ids)
  scope                = "${data.azurerm_storage_account.issuer[0].id}/blobServices/default/containers/$web"
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = each.key
}

# --- What the backup writers hold (AFK-4438): Storage Blob Data
# Contributor's blob actions, which the conditions on their assignments
# (hub-bootstrap) bind, and containers/write, which a Blob Batch's parent
# request needs. Not containers/delete, which no condition binds, so a writer
# can't delete the container; nor containers/read or
# generateUserDelegationKey, which neither barman-cloud nor OpenBao's
# snapshot job calls. A custom role's narrowest assignable scope is a
# resource group: the backup account's.

resource "azurerm_role_definition" "backup_writer" {
  count       = var.backup_storage_account == null ? 0 : 1
  name        = "afk backup writer (${var.backup_storage_account.name})"
  scope       = "${data.azurerm_subscription.current.id}/resourceGroups/${var.backup_storage_account.resource_group_name}"
  description = "afk's backup identities: blobs in their own folder of ${var.backup_storage_account.name}'s ${var.backup_storage_account.container_name}, by condition, and never the container itself."

  permissions {
    actions = ["Microsoft.Storage/storageAccounts/blobServices/containers/write"]
    data_actions = [
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/delete",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/move/action",
    ]
  }

  assignable_scopes = ["${data.azurerm_subscription.current.id}/resourceGroups/${var.backup_storage_account.resource_group_name}"]
}

# --- What Azure's disk CSI driver holds on a cluster afk runs itself
# (AFK-13698, AFK-13715), which hub-bootstrap assigns to the driver's
# identity: disks and snapshots on the volumes' group, and, since a disk is
# attached by updating the VM, the VM's read and write, assigned on the one
# VM alone. Neither reads a disk's contents: no getAccess, which exports one.

resource "azurerm_role_definition" "disk_csi" {
  count       = var.disk_csi == null ? 0 : 1
  name        = "afk disk csi (${var.disk_csi.volumes_resource_group_name})"
  scope       = "${data.azurerm_subscription.current.id}/resourceGroups/${var.disk_csi.volumes_resource_group_name}"
  description = "Azure's disk CSI driver on a cluster afk runs itself: managed disks and snapshots in ${var.disk_csi.volumes_resource_group_name}, and nothing else."

  permissions {
    actions = [
      "Microsoft.Compute/disks/read",
      "Microsoft.Compute/disks/write",
      "Microsoft.Compute/disks/delete",
      "Microsoft.Compute/snapshots/read",
      "Microsoft.Compute/snapshots/write",
      "Microsoft.Compute/snapshots/delete",
    ]
  }

  assignable_scopes = ["${data.azurerm_subscription.current.id}/resourceGroups/${var.disk_csi.volumes_resource_group_name}"]
}

resource "azurerm_role_definition" "disk_csi_attach" {
  count       = var.disk_csi == null ? 0 : 1
  name        = "afk disk csi attach (${var.hub_resource_group_name})"
  scope       = local.hub_group_id
  description = "Azure's disk CSI driver on a cluster afk runs itself: reading and updating a VM, to attach and detach its disks. Assigned on that one VM alone (AFK-13715)."

  permissions {
    actions = [
      "Microsoft.Compute/virtualMachines/read",
      "Microsoft.Compute/virtualMachines/write",
    ]
  }

  assignable_scopes = [local.hub_group_id]
}

# --- Azure's built-in policy for AKS local accounts offers only Audit, so
# this one denies outright, on the hub's group.

resource "azurerm_policy_definition" "aks_no_local_accounts" {
  name         = "afk-aks-deny-local-accounts"
  display_name = "afk: AKS clusters must have local accounts disabled"
  policy_type  = "Custom"
  mode         = "Indexed"
  policy_rule = jsonencode({
    if = {
      allOf = [
        { field = "type", equals = "Microsoft.ContainerService/managedClusters" },
        { field = "Microsoft.ContainerService/managedClusters/disableLocalAccounts", notEquals = true },
      ]
    }
    then = { effect = "deny" }
  })
}

resource "azurerm_resource_group_policy_assignment" "aks_no_local_accounts" {
  name                 = "afk-aks-deny-local-accounts"
  resource_group_id    = local.hub_group_id
  policy_definition_id = azurerm_policy_definition.aks_no_local_accounts.id
}
