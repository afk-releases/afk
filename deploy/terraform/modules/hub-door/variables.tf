variable "name" {
  description = "The AFK's name, which the app registration is named after (afk-<name>-hub)."
  type        = string
}

variable "resource_group_name" {
  description = "The hub's group, which holds its DNS zone."
  type        = string
}

variable "dns_zone_name" {
  description = "The hub's zone. The door's hostnames are records in it."
  type        = string
}

variable "hostnames" {
  description = "The door's hostnames, as records in the zone (\"@\" is the apex): the board, where people sign in; machines, behind a client certificate; designs, behind signed links; join, a cell's join alone (AFK-811); issuer, afk's OIDC issuer documents alone, which AWS fetches to trust a keyless account's tokens (AFK-1073)."
  type = object({
    board    = string
    machines = string
    designs  = string
    join     = string
    issuer   = string
  })
  default = { board = "@", machines = "machines", designs = "designs", join = "join", issuer = "issuer" }
}

variable "door_ip" {
  description = "The front door's public IP, which its gateway's load balancer took on the chart's first install. Null until then: no records."
  type        = string
  default     = null
}

variable "zot_cluster_ip" {
  description = "The hub's Zot's fixed ClusterIP. Its name in the public zone resolves to it, so a node's containerd pulls the hub's images over TLS with a certificate cert-manager issued; nothing outside the cluster can reach it. Null: no record."
  type        = string
  default     = null
}

variable "zot_hostname" {
  type    = string
  default = "zot"
}

variable "client_secret" {
  description = "Where the sign-in app's client secret goes: a Secret in the hub's namespace, which the door's OIDC reads. The job's service account may write that one Secret and nothing else (the chart's Role)."
  type = object({
    namespace = string
    name      = string
  })
}

variable "client_secret_rotation" {
  description = "Bump to renew the sign-in app's client secret (a year's life): the next apply mints a new one and rewrites the cluster's copy. Its expiry is in afk's ops manager's limits register."
  type        = string
  default     = "1"
}
