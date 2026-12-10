# Each identity trusts every cluster issuer it is given (AFK-13698): under
# cluster_oidc_issuer_url as before, and under each of cluster_oidc_issuers
# with the same subject and a suffixed name, or only those it names. The
# issuer's website and the disk CSI driver's group and roles. Mocked
# providers: nothing is planned against Azure.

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
  mock_resource "azurerm_resource_group" {
    override_during = plan
    defaults        = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-example-volumes-rg" }
  }
  mock_resource "azurerm_storage_account" {
    override_during = plan
    defaults        = { id = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-bootstrap-rg/providers/Microsoft.Storage/storageAccounts/afkexampleissuer" }
  }
  mock_data "azurerm_role_definition" {
    defaults = {
      id                 = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000006"
      role_definition_id = "/subscriptions/11111111-2222-4333-8444-555555555555/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000006"
    }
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
  cluster_oidc_issuer_url       = "https://issuer.example/aks/"
  workload_identities = {
    openbao  = { name = "afk-example-openbao", service_accounts = ["openbao/openbao"] }
    disk_csi = { name = "afk-example-disk-csi", service_accounts = ["kube-system/csi-azuredisk-controller-sa"], issuers = ["vm"] }
  }
}

# With one issuer, each credential keeps the key and name it had before
# there were several, so a plan replaces none; an identity limited to
# another issuer gets none.
run "one_issuer_as_before" {
  command = plan

  assert {
    condition = (
      keys(azurerm_federated_identity_credential.workload) == ["openbao:openbao/openbao"] &&
      azurerm_federated_identity_credential.workload["openbao:openbao/openbao"].name == "openbao-openbao" &&
      azurerm_federated_identity_credential.workload["openbao:openbao/openbao"].issuer == "https://issuer.example/aks/" &&
      keys(azurerm_federated_identity_credential.terraform) == [""] &&
      azurerm_federated_identity_credential.terraform[""].name == "hub-terraform-job" &&
      length(azurerm_storage_account.issuer) == 0 &&
      length(azurerm_resource_group.volumes) == 0 &&
      length(azurerm_role_assignment.disk_csi) == 0
    )
    error_message = "With one issuer, the credentials keep their keys and names, and nothing of the second cluster is made."
  }
}

# A second issuer: each credential again under it, same subject, suffixed
# name; the driver's identity on that issuer alone.
run "a_second_issuer" {
  command = plan
  variables {
    cluster_oidc_issuers = [{ url = "https://afkexampleissuer.z33.web.core.windows.net/", suffix = "vm" }]
  }

  assert {
    condition = (
      toset(keys(azurerm_federated_identity_credential.workload)) == toset(["openbao:openbao/openbao", "openbao:openbao/openbao@vm", "disk_csi:kube-system/csi-azuredisk-controller-sa@vm"]) &&
      azurerm_federated_identity_credential.workload["openbao:openbao/openbao@vm"].name == "openbao-openbao-vm" &&
      azurerm_federated_identity_credential.workload["openbao:openbao/openbao@vm"].issuer == "https://afkexampleissuer.z33.web.core.windows.net/" &&
      azurerm_federated_identity_credential.workload["openbao:openbao/openbao@vm"].subject == azurerm_federated_identity_credential.workload["openbao:openbao/openbao"].subject &&
      azurerm_federated_identity_credential.workload["disk_csi:kube-system/csi-azuredisk-controller-sa@vm"].subject == "system:serviceaccount:kube-system:csi-azuredisk-controller-sa" &&
      azurerm_federated_identity_credential.workload["disk_csi:kube-system/csi-azuredisk-controller-sa@vm"].name == "kube-system-csi-azuredisk-controller-sa-vm" &&
      toset(keys(azurerm_federated_identity_credential.terraform)) == toset(["", "vm"]) &&
      azurerm_federated_identity_credential.terraform["vm"].name == "hub-terraform-job-vm" &&
      azurerm_federated_identity_credential.terraform["vm"].subject == azurerm_federated_identity_credential.terraform[""].subject
    )
    error_message = "Each credential is made again for the second issuer with the same subject and a suffixed name, and the driver's for that issuer alone."
  }
}

# The second cluster alone, once the first has gone: its credentials only.
run "the_second_issuer_alone" {
  command = plan
  variables {
    cluster_oidc_issuer_url = ""
    cluster_oidc_issuers    = [{ url = "https://afkexampleissuer.z33.web.core.windows.net/", suffix = "vm" }]
  }

  assert {
    condition = (
      toset(keys(azurerm_federated_identity_credential.workload)) == toset(["openbao:openbao/openbao@vm", "disk_csi:kube-system/csi-azuredisk-controller-sa@vm"]) &&
      keys(azurerm_federated_identity_credential.terraform) == ["vm"] &&
      output.federated
    )
    error_message = "With the second issuer alone, only its credentials exist."
  }
}

run "a_suffix_is_its_own" {
  command = plan
  variables {
    cluster_oidc_issuers = [{ url = "https://a.example/", suffix = "vm" }, { url = "https://b.example/", suffix = "vm" }]
  }
  expect_failures = [var.cluster_oidc_issuers]
}

run "a_suffix_is_plain" {
  command = plan
  variables {
    cluster_oidc_issuers = [{ url = "https://a.example/", suffix = "VM_1" }]
  }
  expect_failures = [var.cluster_oidc_issuers]
}

# The issuer's website: shared keys off, nothing public but the website,
# locked against deletion.
run "the_issuer_website" {
  command = plan
  variables {
    issuer_account_name = "afkexampleissuer"
  }

  assert {
    condition = (
      azurerm_storage_account.issuer[0].resource_group_name == "afk-bootstrap-rg" &&
      azurerm_storage_account.issuer[0].shared_access_key_enabled == false &&
      azurerm_storage_account.issuer[0].allow_nested_items_to_be_public == false &&
      azurerm_storage_account.issuer[0].account_replication_type == "ZRS" &&
      azurerm_storage_account_static_website.issuer[0].storage_account_id == azurerm_storage_account.issuer[0].id &&
      azurerm_management_lock.issuer[0].lock_level == "CanNotDelete"
    )
    error_message = "The issuer's account takes no shared key, serves only its website, and is locked."
  }
}

# The driver: its group, its disk role there, and the attach role on the
# one VM once it is named.
run "the_disk_driver" {
  command = plan
  variables {
    volumes_resource_group_name = "afk-example-volumes-rg"
    disk_csi_identity_key       = "disk_csi"
  }

  assert {
    condition = (
      azurerm_resource_group.volumes[0].name == "afk-example-volumes-rg" &&
      azurerm_role_assignment.disk_csi[0].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-example-volumes-rg" &&
      azurerm_role_assignment.disk_csi[0].principal_type == "ServicePrincipal" &&
      length(azurerm_role_assignment.disk_csi_attach) == 0
    )
    error_message = "The driver holds its disk role on its group, and no VM right until a VM is named."
  }
}

run "the_disk_driver_on_its_vm" {
  command = plan
  variables {
    volumes_resource_group_name = "afk-example-volumes-rg"
    disk_csi_identity_key       = "disk_csi"
    disk_csi_vm_id              = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-hub-rg/providers/Microsoft.Compute/virtualMachines/afk-example-vm"
  }

  assert {
    condition     = azurerm_role_assignment.disk_csi_attach[0].scope == "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-hub-rg/providers/Microsoft.Compute/virtualMachines/afk-example-vm"
    error_message = "The attach role is assigned on the one VM."
  }
}

run "the_disk_driver_on_another_group" {
  command = plan
  variables {
    volumes_resource_group_name = "afk-example-volumes-rg"
    disk_csi_identity_key       = "disk_csi"
    disk_csi_vm_id              = "/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/afk-example-volumes-rg/providers/Microsoft.Compute/virtualMachines/afk-example-vm"
  }
  expect_failures = [azurerm_role_assignment.disk_csi_attach]
}

# Before the tenant root defines the driver's roles, none is assigned.
run "the_disk_driver_before_the_tenant_root" {
  command = plan
  variables {
    volumes_resource_group_name = "afk-example-volumes-rg"
    disk_csi_identity_key       = "disk_csi"
    tenant_applied              = false
  }

  assert {
    condition     = length(azurerm_resource_group.volumes) == 1 && length(azurerm_role_assignment.disk_csi) == 0
    error_message = "The group is made, and the driver's role waits for the tenant root."
  }
}
