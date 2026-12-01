# the example AFK's hub's front door (AFK-810): the sign-in app registration, its
# client secret delivered into the cluster, and the door's records. Beside
# main.tf rather than in it, as its own module (modules/hub-door), so a client
# AFK takes it unchanged.
#
# The door's IP and Zot's ClusterIP come from the chart (afk/deploy/hub): the
# first after its first install, the second fixed in its values.

# In the job, the cluster's own API as the job's service account, which may
# write the one Secret below (the chart's Role). In a person's apply.sh hub,
# their kubeconfig's afk-example context (KUBE_CONFIG_PATH, KUBE_CTX).
provider "kubernetes" {}

variable "door_ip" {
  type    = string
  default = null
}

variable "zot_cluster_ip" {
  type    = string
  default = null
}

module "door" {
  source = "../afk/deploy/terraform/modules/hub-door"

  name                = "example"
  resource_group_name = "afk-hub-rg"
  dns_zone_name       = "afk.example.com"
  door_ip             = var.door_ip
  zot_cluster_ip      = var.zot_cluster_ip
  # Only the cluster's copy of the secret waits on the cluster (AFK-1075):
  # element() is "afk" itself, and module.hub.cluster_name the reference that
  # orders it. A depends_on on the whole module would defer the door's
  # azuread_client_config to apply whenever the cluster changes, so every
  # cluster plan read the sign-in app and its service principal as changing
  # their owners. The door's records follow the chart's first install, which
  # follows the cluster.
  client_secret = { namespace = element(["afk", module.hub.cluster_name], 0), name = "afk-hub-oidc" }
  # Bump to renew the client secret (expires a year after it was minted).
  client_secret_rotation = "1"
}

output "sign_in_client_id" {
  value = module.door.client_id
}

output "sign_in_tenant_id" {
  value = module.door.tenant_id
}

output "sign_in_client_secret_expires" {
  value = module.door.client_secret_expires
}

output "door_hostnames" {
  value = module.door.hostnames
}
