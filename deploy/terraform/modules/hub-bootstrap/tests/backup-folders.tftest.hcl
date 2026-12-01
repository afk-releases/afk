# Each backup identity is confined to its own folder of the backup container
# (AFK-1984): a condition on its role assignment refuses a blob read, list,
# write or delete outside it. The writers hold the role hub-bootstrap-tenant
# defines (its own tests read the role), and the account takes no shared key
# (AFK-4438). Mocked providers: nothing is planned against Azure.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001", object_id = "00000000-0000-0000-0000-000000000002" }
  }
  mock_data "azurerm_subscription" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = { principal_id = "00000000-0000-0000-0000-000000000004" }
  }
  mock_resource "azurerm_role_assignment" {
    override_during = plan
    defaults        = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-rg/providers/Microsoft.Storage/storageAccounts/afkexamplebackups/blobServices/default/containers/pgbackups/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-000000000005" }
  }
  # Looked up by name, a role definition's role_definition_id and id are
  # both its whole resource id, as azurerm 4.81 sets them.
  mock_data "azurerm_role_definition" {
    defaults = {
      id                 = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000006"
      role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000006"
    }
  }
  mock_data "azurerm_storage_account" {
    defaults = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-rg/providers/Microsoft.Storage/storageAccounts/afkexamplebackups" }
  }
}
mock_provider "azapi" {}
mock_provider "time" {}

variables {
  location                      = "uksouth"
  bootstrap_resource_group_name = "afk-bootstrap-rg"
  hub_resource_group_name       = "afk-hub-rg"
  terraform_identity_name       = "afk-terraform"
  key_vault_name                = "afk-example-kv"
  state_account_name            = "afkexampletfstate"
  dns_zone_name                 = "afk.example.com"
  budget                        = { amount = 100, start_date = "2026-10-01T00:00:00Z", emails = ["ops@example.com"] }
  workload_identities = {
    openbao          = { name = "afk-example-openbao", service_accounts = ["openbao/openbao"] }
    pg_backup        = { name = "afk-example-pg-backup", service_accounts = ["afk/afk-pg"] }
    pg_restore_drill = { name = "afk-example-pg-restore-drill", service_accounts = ["afk-restore-drill/afk-pg-drill"] }
  }
  backup_identity_keys        = ["pg_backup", "openbao"]
  backup_reader_identity_keys = ["pg_restore_drill"]
  backup_identity_folders = {
    pg_backup        = "example-hub"
    pg_restore_drill = "example-hub"
    openbao          = "openbao-example-hub/"
  }
  backup_storage_account = { name = "afkexamplebackups", resource_group_name = "afk-rg", container_name = "pgbackups" }
}

run "each_in_its_folder" {
  command = plan

  # The writers' conditions are set as their assignments are made; the
  # drill's goes on in place, through azapi.
  assert {
    condition = (
      length(azapi_update_resource.backup_condition) == 1 &&
      azurerm_role_assignment.backup["pg_backup"].condition_version == "2.0" &&
      azapi_update_resource.backup_condition["pg_restore_drill"].resource_id == azurerm_role_assignment.backup_reader["pg_restore_drill"].id &&
      azapi_update_resource.backup_condition["pg_restore_drill"].type == "Microsoft.Authorization/roleAssignments@2022-04-01" &&
      azapi_update_resource.backup_condition["pg_restore_drill"].body.properties.conditionVersion == "2.0"
    )
    error_message = "The writers carry their conditions on their assignments, and the drill's goes on through azapi."
  }

  # The writers hold the tenant root's custom role, looked up by its name at
  # the backup account's group, in the id form Azure gives an assignment.
  assert {
    condition = (
      azurerm_role_assignment.backup["openbao"].role_definition_id == "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000006" &&
      data.azurerm_role_definition.backup_writer[0].name == "afk backup writer (afkexamplebackups)" &&
      data.azurerm_role_definition.backup_writer[0].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-rg"
    )
    error_message = "The writers hold afk backup writer, defined at the backup account's group."
  }

  # The account answers Entra ID alone: a shared key or SAS would bypass
  # every condition.
  assert {
    condition = (
      azapi_update_resource.backup_shared_key[0].body.properties.allowSharedKeyAccess == false &&
      azapi_update_resource.backup_shared_key[0].resource_id == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-rg/providers/Microsoft.Storage/storageAccounts/afkexamplebackups"
    )
    error_message = "Shared-key access is off on the backup account."
  }

  # afk-pg's identity: reads, lists, writes and deletes, each under its folder.
  assert {
    condition = (
      length(regexall("@Resource\\[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path\\] StringStartsWith 'example-hub'", azurerm_role_assignment.backup["pg_backup"].condition)) == 2 &&
      length(regexall("@Request\\[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:prefix\\] StringStartsWith 'example-hub'", azurerm_role_assignment.backup["pg_backup"].condition)) == 1 &&
      strcontains(azurerm_role_assignment.backup["pg_backup"].condition, "!(ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/delete'})")
    )
    error_message = "afk-pg's identity reads, lists, writes and deletes only under example-hub."
  }

  # OpenBao's: its snapshot prefix, and nothing of afk-pg's.
  assert {
    condition = (
      length(regexall("StringStartsWith 'openbao-example-hub/'", azurerm_role_assignment.backup["openbao"].condition)) == 3 &&
      !strcontains(azurerm_role_assignment.backup["openbao"].condition, "'example-hub'")
    )
    error_message = "OpenBao's identity reaches only openbao-example-hub/."
  }

  # The drill's: reads and lists afk-pg's folder.
  assert {
    condition = (
      length(regexall("StringStartsWith 'example-hub'", azapi_update_resource.backup_condition["pg_restore_drill"].body.properties.condition)) == 2 &&
      !strcontains(azapi_update_resource.backup_condition["pg_restore_drill"].body.properties.condition, "blobs/write")
    )
    error_message = "The drill's identity reads and lists only under example-hub."
  }
}

run "every_identity_needs_a_folder" {
  command = plan
  variables {
    backup_identity_folders = { pg_backup = "example-hub", pg_restore_drill = "example-hub" }
  }
  expect_failures = [var.backup_identity_folders]
}

run "a_folder_is_a_plain_prefix" {
  command = plan
  variables {
    backup_identity_folders = { pg_backup = "example-hub", pg_restore_drill = "example-hub", openbao = "/openbao'" }
  }
  expect_failures = [var.backup_identity_folders]
}

# A fresh install's first apply, before the tenant root exists: no keys, and
# no assignment of the writers' role, which that root defines (AFK-7277).
run "before_the_tenant_root" {
  command = plan
  variables {
    tenant_applied = false
  }

  assert {
    condition = (
      !local.keys && !local.backups &&
      length(azurerm_role_assignment.backup_reader) == 1
    )
    error_message = "Before the tenant root, the keys and the writers' assignments wait; the drill's reader assignment doesn't."
  }
}
