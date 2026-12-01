# The hub's front door's half in Azure (AFK-810): the app registration people
# sign in through, its client secret delivered to the cluster, and the door's
# records in the zone. Reusable by a client AFK: nothing here names Dev Squad.
#
# afk-terraform holds Graph Application.ReadWrite.OwnedBy and no more, so it
# owns this app and can assign nobody to it. The door admits whoever the app
# signs in (AFK-1036); inside, afk shows anyone without a role (the chart's
# `admins`, until roles at a scope) only its no-role page.

locals {
  fqdn = { for k, h in var.hostnames : k => h == "@" ? var.dns_zone_name : "${h}.${var.dns_zone_name}" }
}

data "azuread_client_config" "current" {}

# Microsoft Graph's delegated scopes a sign-in asks for. Each user consents to
# them at their first sign-in; none needs an administrator.
locals {
  graph_app_id = "00000003-0000-0000-c000-000000000000"
  graph_scopes = {
    openid  = "37f7f235-527c-4136-accd-4a02d197296e"
    profile = "14dad69e-099b-42c9-810b-d002981feec1"
    email   = "64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0"
  }
}

resource "azuread_application" "sign_in" {
  display_name     = "afk-${var.name}-hub"
  sign_in_audience = "AzureADMyOrg"
  owners           = [data.azuread_client_config.current.object_id]

  web {
    # Envoy Gateway's OIDC callback, on the board's hostname only.
    redirect_uris = ["https://${local.fqdn.board}/oauth2/callback"]
    logout_url    = "https://${local.fqdn.board}/"
  }

  required_resource_access {
    resource_app_id = local.graph_app_id
    dynamic "resource_access" {
      for_each = local.graph_scopes
      content {
        id   = resource_access.value
        type = "Scope"
      }
    }
  }

  # v2 tokens, whose issuer is the tenant's v2.0 endpoint the door's JWT
  # check names.
  api {
    requested_access_token_version = 2
  }

  optional_claims {
    id_token {
      name = "preferred_username"
    }
  }
}

resource "azuread_service_principal" "sign_in" {
  client_id = azuread_application.sign_in.client_id
  owners    = [data.azuread_client_config.current.object_id]
}

# Envoy's OIDC takes a client secret and nothing else, so federation can't
# be used here: its expiry is in afk's ops manager's limits register.
resource "azuread_application_password" "sign_in" {
  application_id = azuread_application.sign_in.id
  display_name   = "afk hub front door"
  end_date       = timeadd(time_static.secret_minted.rfc3339, "8760h")

  # A renewal mints the new secret, and rewrites the cluster's copy, before
  # the old one goes.
  lifecycle {
    create_before_destroy = true
  }
}

# Renewing the secret is a landed commit that bumps client_secret_rotation,
# then the job's apply: the job applies whole plans, never -replace.
resource "time_static" "secret_minted" {
  triggers = { rotation = var.client_secret_rotation }
}

resource "kubernetes_secret_v1" "client_secret" {
  metadata {
    name      = var.client_secret.name
    namespace = var.client_secret.namespace
    labels    = { "app.kubernetes.io/managed-by" = "afk-terraform" }
  }
  data = {
    "client-secret" = azuread_application_password.sign_in.value
  }
}

resource "azurerm_dns_a_record" "door" {
  for_each            = var.door_ip == null ? {} : var.hostnames
  name                = each.value
  zone_name           = var.dns_zone_name
  resource_group_name = var.resource_group_name
  ttl                 = 300
  records             = [var.door_ip]
}

resource "azurerm_dns_a_record" "zot" {
  count               = var.zot_cluster_ip == null ? 0 : 1
  name                = var.zot_hostname
  zone_name           = var.dns_zone_name
  resource_group_name = var.resource_group_name
  ttl                 = 300
  records             = [var.zot_cluster_ip]
}
