# What the bootstrap's deployment identity holds (AFK-7277): Contributor,
# role assignments only under its condition, locks, policy only where its own
# guards are, and keys; never a role definition, a policy exemption or a
# storage data role. So it can't exempt a resource from the Deny on outside
# issuers, which sits where it holds nothing. Mocked providers: nothing is
# planned against Azure.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001", object_id = "00000000-0000-0000-0000-000000000002" }
  }
  mock_data "azurerm_subscription" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555" }
  }
  # Looked up by name, as every role here is, a role definition's
  # role_definition_id is its whole resource id, as azurerm 4.81 sets it.
  mock_data "azurerm_role_definition" {
    defaults = { role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/aaaaaaaa-0000-4000-8000-000000000001" }
  }
  mock_data "azurerm_user_assigned_identity" {
    defaults = { principal_id = "00000000-0000-0000-0000-000000000004" }
  }
  mock_data "azurerm_key_vault" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.KeyVault/vaults/afk-example-kv" }
  }
  mock_data "azurerm_storage_account" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.Storage/storageAccounts/afkexampletfstate" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    override_during = plan
    defaults = {
      id           = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/afk-bootstrap"
      principal_id = "00000000-0000-0000-0000-0000000000b0"
    }
  }
  mock_resource "azurerm_role_definition" {
    override_during = plan
    defaults = {
      role_definition_id          = "bbbbbbbb-0000-4000-8000-000000000001"
      role_definition_resource_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/bbbbbbbb-0000-4000-8000-000000000001"
    }
  }
  mock_resource "azurerm_policy_definition" {
    override_during = plan
    defaults        = { id = "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/policyDefinitions/afk-federation-issuers" }
  }
}
mock_provider "azapi" {}
mock_provider "azuread" {
  mock_data "azuread_application_published_app_ids" {
    defaults = { result = { MicrosoftGraph = "00000003-0000-0000-c000-000000000000" } }
  }
  mock_data "azuread_service_principal" {
    defaults = { object_id = "00000000-0000-0000-0000-000000000003", app_role_ids = { "Application.ReadWrite.OwnedBy" = "18a4783c-866b-4cc7-a460-3d5e5662c884" } }
  }
}

# The roles that grant, each with an id of its own, so none is among those
# assigned.
override_data {
  target = data.azurerm_role_definition.granting["Owner"]
  values = { role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/cccccccc-0000-4000-8000-000000000001" }
}
override_data {
  target = data.azurerm_role_definition.granting["User Access Administrator"]
  values = { role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/cccccccc-0000-4000-8000-000000000002" }
}
override_data {
  target = data.azurerm_role_definition.granting["Role Based Access Control Administrator"]
  values = { role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/cccccccc-0000-4000-8000-000000000003" }
}
override_data {
  target = data.azurerm_role_definition.granting["Key Vault Crypto Officer"]
  values = { role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/cccccccc-0000-4000-8000-000000000004" }
}

variables {
  location                      = "uksouth"
  bootstrap_resource_group_name = "afk-bootstrap-rg"
  hub_resource_group_name       = "afk-hub-rg"
  terraform_identity_name       = "afk-terraform"
  key_vault_name                = "afk-example-kv"
  state_account_name            = "afkexampletfstate"
  admin_object_ids              = ["00000000-0000-0000-0000-0000000000a1"]
  cluster_oidc_issuer_url       = "https://issuer.example/hub/"
  allowed_issuers               = ["https://issuer.example/hub/", "https://issuer.example/staging/"]
  management_group_id           = "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001"
  other_subscription_ids        = ["99999999-2222-4333-8444-555555555555"]
  policy_subscription_ids       = ["99999999-2222-4333-8444-555555555555"]
  key_vault_ids                 = ["/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.KeyVault/vaults/afk-example-kv"]
  assigned_principal_ids        = ["00000000-0000-0000-0000-0000000000d1", "00000000-0000-0000-0000-0000000000d2"]
  assigned_role_definition_ids  = ["eeeeeeee-0000-4000-8000-000000000001"]
  backup_storage_account        = { name = "afkexamplebackups", resource_group_name = "afk-rg", container_name = "pgbackups" }
}

run "what_it_holds" {
  command = plan

  # Federated to one service account, on the job's cluster.
  assert {
    condition = (
      azurerm_federated_identity_credential.deployment[""].subject == "system:serviceaccount:afk-bootstrap:terraform" &&
      azurerm_federated_identity_credential.deployment[""].issuer == "https://issuer.example/hub/"
    )
    error_message = "The deployment identity federates to afk-bootstrap/terraform alone."
  }

  # Contributor, the conditioned assigner and locks on both subscriptions;
  # policy on the sandbox alone; keys on the vaults named.
  assert {
    condition = (
      toset(keys(azurerm_role_assignment.deployment_contributor)) == toset(["/subscriptions/11111111-2222-4333-8444-555555555555", "/subscriptions/99999999-2222-4333-8444-555555555555"]) &&
      toset(keys(azurerm_role_assignment.deployment_assign)) == toset(keys(azurerm_role_assignment.deployment_contributor)) &&
      toset(keys(azurerm_role_assignment.deployment_locks)) == toset(keys(azurerm_role_assignment.deployment_contributor)) &&
      toset(keys(azurerm_role_assignment.deployment_policy)) == toset(["/subscriptions/99999999-2222-4333-8444-555555555555"]) &&
      length(azurerm_role_assignment.deployment_keys) == 1 &&
      alltrue([for a in azurerm_role_assignment.deployment_keys : a.role_definition_name == "Key Vault Crypto Officer"]) &&
      alltrue([for a in azurerm_role_assignment.deployment_assign : a.role_definition_name == "Role Based Access Control Administrator" && a.condition_version == "2.0"])
    )
    error_message = "The deployment identity holds Contributor, the conditioned assigner and locks on each subscription, policy on the sandbox alone, and keys on the vaults named."
  }

  # Each custom role is named under the subscription it is assigned in, as
  # Azure reads it back, so no plan after the first replaces it.
  assert {
    condition = (
      azurerm_role_assignment.deployment_locks["/subscriptions/99999999-2222-4333-8444-555555555555"].role_definition_id == "/subscriptions/99999999-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/bbbbbbbb-0000-4000-8000-000000000001" &&
      azurerm_role_assignment.deployment_locks["/subscriptions/11111111-2222-4333-8444-555555555555"].role_definition_id == "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/bbbbbbbb-0000-4000-8000-000000000001" &&
      azurerm_role_assignment.deployment_policy["/subscriptions/99999999-2222-4333-8444-555555555555"].role_definition_id == "/subscriptions/99999999-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/bbbbbbbb-0000-4000-8000-000000000001"
    )
    error_message = "Each custom role assignment names its role under its own subscription."
  }

  # The condition binds writes and deletes alike: only the roles assigned,
  # only service principals, only the principals named.
  assert {
    condition = (
      strcontains(azurerm_role_assignment.deployment_assign["/subscriptions/11111111-2222-4333-8444-555555555555"].condition, "!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})") &&
      strcontains(azurerm_role_assignment.deployment_assign["/subscriptions/11111111-2222-4333-8444-555555555555"].condition, "!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})") &&
      length(regexall("@Request\\[Microsoft.Authorization/roleAssignments:RoleDefinitionId\\] ForAnyOfAnyValues:GuidEquals \\{aaaaaaaa-0000-4000-8000-000000000001, bbbbbbbb-0000-4000-8000-000000000001, eeeeeeee-0000-4000-8000-000000000001\\}", output.assign_condition)) == 1 &&
      length(regexall("@Resource\\[Microsoft.Authorization/roleAssignments:RoleDefinitionId\\] ForAnyOfAnyValues:GuidEquals \\{aaaaaaaa-0000-4000-8000-000000000001, bbbbbbbb-0000-4000-8000-000000000001, eeeeeeee-0000-4000-8000-000000000001\\}", output.assign_condition)) == 1 &&
      length(regexall("@(Request|Resource)\\[Microsoft.Authorization/roleAssignments:PrincipalType\\] ForAnyOfAnyValues:StringEqualsIgnoreCase \\{'ServicePrincipal'\\}", output.assign_condition)) == 2 &&
      length(regexall("@(Request|Resource)\\[Microsoft.Authorization/roleAssignments:PrincipalId\\] ForAnyOfAnyValues:GuidEquals \\{00000000-0000-0000-0000-0000000000d1, 00000000-0000-0000-0000-0000000000d2\\}", output.assign_condition)) == 2
    )
    error_message = "The condition holds writes and deletes to the roles assigned, service principals and the principals named."
  }

  # No role it holds defines a role or exempts from a policy: locks alone,
  # and policy assignments and definitions alone, never an exemption, and
  # no data action anywhere.
  assert {
    condition = (
      toset(azurerm_role_definition.locks.permissions[0].actions) == toset(["Microsoft.Authorization/locks/*"]) &&
      try(length(azurerm_role_definition.locks.permissions[0].data_actions), 0) == 0 &&
      alltrue([for a in azurerm_role_definition.policy[0].permissions[0].actions : can(regex("^Microsoft\\.Authorization/policy(Assignments|Definitions)/(read|write|delete)$", a))]) &&
      try(length(azurerm_role_definition.policy[0].permissions[0].data_actions), 0) == 0 &&
      toset(azurerm_role_definition.policy[0].assignable_scopes) == toset(["/subscriptions/99999999-2222-4333-8444-555555555555"]) &&
      alltrue([for d in [azurerm_role_definition.locks, azurerm_role_definition.policy[0]] : alltrue([for a in d.permissions[0].actions : !strcontains(lower(a), "roledefinitions") && !strcontains(lower(a), "policyexemptions") && a != "*"])])
    )
    error_message = "The locks role holds locks alone, and the policy role assignments and definitions on the sandbox alone: neither defines a role or exempts."
  }

  # Its built-in roles are Contributor, which can't write in
  # Microsoft.Authorization, the conditioned assigner and Key Vault Crypto
  # Officer, and nothing in Storage.
  assert {
    condition = alltrue([
      for a in concat(values(azurerm_role_assignment.deployment_contributor), values(azurerm_role_assignment.deployment_assign), values(azurerm_role_assignment.deployment_keys)) :
      contains(["Contributor", "Role Based Access Control Administrator", "Key Vault Crypto Officer"], a.role_definition_name)
    ])
    error_message = "The deployment identity holds no built-in role but Contributor, Role Based Access Control Administrator and Key Vault Crypto Officer."
  }

  # The Deny, defined and assigned at the root management group.
  assert {
    condition = (
      azurerm_policy_definition.federation_issuers.management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      azurerm_management_group_policy_assignment.federation_issuers[0].management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      jsondecode(azurerm_policy_definition.federation_issuers.policy_rule).then.effect == "deny" &&
      jsondecode(azurerm_policy_definition.federation_issuers.policy_rule).if.allOf[1].field == "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/issuer" &&
      jsondecode(azurerm_management_group_policy_assignment.federation_issuers[0].parameters).allowedIssuers.value == ["https://issuer.example/hub/", "https://issuer.example/staging/"]
    )
    error_message = "The Deny on outside issuers is defined and assigned at the root management group, allowing afk's clusters alone."
  }

  # People's grants go to the fixed principals named, never the applier.
  assert {
    condition = (
      keys(azurerm_role_assignment.admin_cluster) == ["00000000-0000-0000-0000-0000000000a1"] &&
      azurerm_role_assignment.admin_cluster["00000000-0000-0000-0000-0000000000a1"].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-hub-rg" &&
      azurerm_resource_group_policy_assignment.aks_no_local_accounts.resource_group_id == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-hub-rg"
    )
    error_message = "The people's grants name the principals in admin_object_ids."
  }

  # The writers' role, defined here: the blob actions and the batch's
  # containers/write, never deleting or reading the container.
  assert {
    condition = (
      azurerm_role_definition.backup_writer[0].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-rg" &&
      toset(azurerm_role_definition.backup_writer[0].permissions[0].actions) == toset(["Microsoft.Storage/storageAccounts/blobServices/containers/write"]) &&
      length(azurerm_role_definition.backup_writer[0].permissions[0].data_actions) == 5 &&
      alltrue([for a in azurerm_role_definition.backup_writer[0].permissions[0].data_actions : startswith(a, "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/")])
    )
    error_message = "The writers' role holds the blob actions and containers/write alone."
  }
}

# It never may assign roles to itself.
run "never_itself" {
  command = plan
  variables {
    assigned_principal_ids = ["00000000-0000-0000-0000-0000000000d1", "00000000-0000-0000-0000-0000000000b0"]
  }
  expect_failures = [azurerm_role_assignment.deployment_assign]
}

# Nor assign a role that grants.
run "never_a_granting_role" {
  command = plan
  variables {
    assigned_role_definition_ids = ["cccccccc-0000-4000-8000-000000000003"]
  }
  expect_failures = [azurerm_role_assignment.deployment_assign]
}

# Its own cluster's issuer is one the Deny allows.
run "its_issuer_allowed" {
  command = plan
  variables {
    allowed_issuers = ["https://issuer.example/staging/"]
  }
  expect_failures = [azurerm_management_group_policy_assignment.federation_issuers]
}

# Before the cluster exists: no federated credential and no Deny yet, which
# with no issuer to allow would refuse every one in the tenant.
run "before_the_cluster" {
  command = plan
  variables {
    cluster_oidc_issuer_url = ""
    allowed_issuers         = []
  }

  assert {
    condition = (
      length(azurerm_policy_definition.issuer_shared_keys) == 0 &&
      length(azurerm_federated_identity_credential.deployment) == 0 &&
      length(azurerm_management_group_policy_assignment.federation_issuers) == 0
    )
    error_message = "With no issuer, nothing is federated and the Deny isn't assigned."
  }
}

# A second cluster the job runs on (AFK-13698): the deployment identity
# trusts its issuer too, with the same subject and a suffixed name, and the
# Deny must allow it.
run "a_second_issuer" {
  command = plan
  variables {
    cluster_oidc_issuers = [{ url = "https://issuer.example/vm/", suffix = "vm" }]
    allowed_issuers      = ["https://issuer.example/hub/", "https://issuer.example/staging/", "https://issuer.example/vm/"]
  }

  assert {
    condition = (
      toset(keys(azurerm_federated_identity_credential.deployment)) == toset(["", "vm"]) &&
      azurerm_federated_identity_credential.deployment[""].name == "afk-bootstrap-terraform" &&
      azurerm_federated_identity_credential.deployment["vm"].name == "afk-bootstrap-terraform-vm" &&
      azurerm_federated_identity_credential.deployment["vm"].issuer == "https://issuer.example/vm/" &&
      azurerm_federated_identity_credential.deployment["vm"].subject == "system:serviceaccount:afk-bootstrap:terraform"
    )
    error_message = "The deployment identity trusts the second issuer for the same service account alone."
  }
}

run "a_second_issuer_allowed" {
  command = plan
  variables {
    cluster_oidc_issuers = [{ url = "https://issuer.example/vm/", suffix = "vm" }]
  }
  expect_failures = [azurerm_management_group_policy_assignment.federation_issuers]
}

# With no issuer website, neither Deny on its account and no read of it.
run "no_issuer_website" {
  command = plan

  assert {
    condition = (
      length(azurerm_policy_definition.issuer_no_delete) == 0 &&
      length(azurerm_management_group_policy_assignment.issuer_no_delete) == 0 &&
      length(azurerm_policy_definition.issuer_shared_keys) == 0 &&
      length(data.azapi_resource.issuer) == 0
    )
    error_message = "With no issuer_account_name, nothing guards or reads an issuer account."
  }
}

# The issuer's website: the people write its $web container, and nothing of
# afk's is granted a data role on it.
run "the_issuer_website" {
  command = plan
  variables {
    issuer_account_name = "afkexampleissuer"
  }
  override_data {
    target = data.azurerm_storage_account.issuer[0]
    values = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.Storage/storageAccounts/afkexampleissuer" }
  }
  override_data {
    target = data.azapi_resource.issuer[0]
    values = { output = { properties = { allowSharedKeyAccess = false } } }
  }

  # A denyAction where afk-bootstrap holds nothing refuses deleting the
  # account, or the group it is in, whatever its locks role could lift.
  assert {
    condition = (
      azurerm_policy_definition.issuer_no_delete[0].management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      azurerm_management_group_policy_assignment.issuer_no_delete[0].management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      azurerm_policy_definition.issuer_no_delete[0].mode == "Indexed" &&
      jsondecode(azurerm_policy_definition.issuer_no_delete[0].policy_rule) == {
        if = {
          allOf = [
            { field = "type", equals = "Microsoft.Storage/storageAccounts" },
            { field = "name", equals = "afkexampleissuer" },
          ]
        }
        then = {
          effect = "denyAction"
          details = {
            actionNames      = ["delete"]
            cascadeBehaviors = { resourceGroup = "deny" }
          }
        }
      }
    )
    error_message = "A denyAction at the root management group refuses deleting the issuer's account and its group."
  }

  assert {
    condition = (
      keys(azurerm_role_assignment.admin_issuer) == ["00000000-0000-0000-0000-0000000000a1"] &&
      azurerm_role_assignment.admin_issuer["00000000-0000-0000-0000-0000000000a1"].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.Storage/storageAccounts/afkexampleissuer/blobServices/default/containers/$web" &&
      azurerm_role_assignment.admin_issuer["00000000-0000-0000-0000-0000000000a1"].role_definition_name == "Storage Blob Data Contributor"
    )
    error_message = "The people named, and only they, write the issuer's $web container."
  }

  # A Deny where afk-bootstrap holds nothing keeps the account's shared keys
  # off, whatever its Contributor and locks could otherwise undo.
  assert {
    condition = (
      azurerm_policy_definition.issuer_shared_keys[0].management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      azurerm_management_group_policy_assignment.issuer_shared_keys[0].management_group_id == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      jsondecode(azurerm_policy_definition.issuer_shared_keys[0].policy_rule).then.effect == "deny" &&
      jsondecode(azurerm_policy_definition.issuer_shared_keys[0].policy_rule).if.allOf == [
        { field = "type", equals = "Microsoft.Storage/storageAccounts" },
        { field = "name", equals = "afkexampleissuer" },
        { field = "Microsoft.Storage/storageAccounts/allowSharedKeyAccess", notEquals = false },
      ]
    )
    error_message = "A Deny at the root management group refuses the issuer's account with shared keys anything but off."
  }
}

# An account whose shared keys were turned on before the Deny on them
# existed stops the apply, as one that never set them off does.
run "issuer_shared_keys_on" {
  command = plan
  variables {
    issuer_account_name = "afkexampleissuer"
  }
  override_data {
    target = data.azapi_resource.issuer[0]
    values = { output = { properties = { allowSharedKeyAccess = true } } }
  }
  expect_failures = [data.azapi_resource.issuer[0]]
}

run "issuer_shared_keys_unset" {
  command = plan
  variables {
    issuer_account_name = "afkexampleissuer"
  }
  override_data {
    target = data.azapi_resource.issuer[0]
    values = { output = { properties = {} } }
  }
  expect_failures = [data.azapi_resource.issuer[0]]
}

# The disk CSI driver's two roles (AFK-13715): disks and snapshots at the
# volumes' group; a VM's read and write at the hub's group, for hub-bootstrap
# to assign on the one VM; neither exports a disk; both among the roles
# afk-bootstrap may assign.
run "the_disk_driver" {
  command = plan
  variables {
    disk_csi = { volumes_resource_group_name = "afk-example-volumes-rg" }
  }

  assert {
    condition = (
      azurerm_role_definition.disk_csi[0].name == "afk disk csi (afk-example-volumes-rg)" &&
      toset(azurerm_role_definition.disk_csi[0].assignable_scopes) == toset(["/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-example-volumes-rg"]) &&
      alltrue([for a in azurerm_role_definition.disk_csi[0].permissions[0].actions : can(regex("^Microsoft\\.Compute/(disks|snapshots)/(read|write|delete)$", a))]) &&
      length(azurerm_role_definition.disk_csi[0].permissions[0].actions) == 6 &&
      azurerm_role_definition.disk_csi_attach[0].name == "afk disk csi attach (afk-hub-rg)" &&
      toset(azurerm_role_definition.disk_csi_attach[0].assignable_scopes) == toset(["/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-hub-rg"]) &&
      toset(azurerm_role_definition.disk_csi_attach[0].permissions[0].actions) == toset(["Microsoft.Compute/virtualMachines/read", "Microsoft.Compute/virtualMachines/write"]) &&
      try(length(azurerm_role_definition.disk_csi[0].permissions[0].data_actions), 0) == 0 &&
      try(length(azurerm_role_definition.disk_csi_attach[0].permissions[0].data_actions), 0) == 0 &&
      strcontains(output.assign_condition, "bbbbbbbb-0000-4000-8000-000000000001")
    )
    error_message = "The driver's roles hold disks and snapshots at its group, and a VM's read and write at the hub's group, nothing more."
  }
}
