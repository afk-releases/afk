variable "cluster_name" {
  description = "The EKS cluster's name. aws-bootstrap's Pod Identity trusts name it too, so the two must match."
  type        = string
}

variable "kubernetes_version" {
  description = "1.36 where EKS offers it: the cell's placement policy uses MutatingAdmissionPolicy, and the fence falls back to a webhook below it."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnets, in at least two Availability Zones, for the control plane's interfaces and every node group. The module never makes a network."
  type        = list(string)
}

variable "endpoint_public_access_cidrs" {
  description = "Where the cluster's API may be reached from outside the VPC: the delivering cluster's egress, and operators'. Empty keeps the endpoint private."
  type        = list(string)
  default     = []
}

variable "roles" {
  description = "aws-bootstrap's role ARNs (its eks_roles output): the cluster's, the nodes', and the add-ons' Pod Identity roles. This module makes no IAM."
  type = object({
    cluster            = string
    node               = string
    vpc_cni            = string
    ebs_csi            = string
    efs_csi            = optional(string)
    load_balancer      = string
    cluster_autoscaler = string
  })
}

variable "secrets_key_arn" {
  description = "aws-bootstrap's disks key: it encrypts the cluster's Secrets, and every node's root volume."
  type        = string
}

variable "pools" {
  description = <<-EOT
    The node groups, keyed by a short name (AFK-2552's pools as data). A pool
    marked `burst` scales from zero up to `max_nodes` by Cluster Autoscaler, and
    only its maximum moves without the user's card (AFK-1961); every other pool
    is always on, at `min_nodes` to `max_nodes`. Graviton by default. A pool
    with `subnet_ids` puts its nodes only there; one without takes the
    cluster's.
  EOT
  type = map(object({
    instance_types = list(string)
    min_nodes      = optional(number, 1)
    max_nodes      = number
    burst          = optional(bool, false)
    ami_type       = optional(string, "AL2023_ARM_64_STANDARD")
    disk_size_gb   = optional(number, 64)
    subnet_ids     = optional(list(string))
    labels         = optional(map(string), {})
    taints = optional(list(object({
      key    = string
      value  = string
      effect = optional(string, "NO_SCHEDULE")
    })), [])
  }))

  validation {
    condition     = length([for p in var.pools : p if !p.burst]) > 0
    error_message = "At least one pool is always on: the cluster's add-ons, and afk's steady pods, run there."
  }
  validation {
    condition     = alltrue([for p in var.pools : p.max_nodes >= (p.burst ? 1 : p.min_nodes)])
    error_message = "A pool's max_nodes is at least its min_nodes, and a burst pool's at least 1."
  }
  validation {
    condition     = alltrue([for p in var.pools : p.subnet_ids == null || length(p.subnet_ids) > 0])
    error_message = "A pool's subnet_ids, where given, name at least one subnet."
  }
}

variable "node_fence" {
  description = "Load the node fence (node-fence/) on every node before its kubelet starts: a pod reaches nothing on its own node but the Pod Identity agent, which the VPC CNI's network policy can't refuse (AFK-5552); and from a pod's first packet, before its network policies attach, no pod reaches instance metadata or any node's kubelet or kube-proxy health port (AFK-14910). Fails closed: a node whose rules don't load never runs its kubelet."
  type        = bool
  default     = false
}

variable "access_entries" {
  description = "IAM principals that reach the cluster's API, each with the EKS access policy it holds cluster-wide (AmazonEKSClusterAdminPolicy, AmazonEKSViewPolicy, ...). The cluster's creator gets nothing implicit."
  type = map(object({
    principal_arn = string
    policy        = string
  }))
  default = {}
}

variable "pod_identities" {
  description = "afk's own parts' Pod Identity associations: a role from aws-bootstrap, for one namespace and service account. aws-bootstrap's trust names the same pair, so the two must match."
  type = map(object({
    namespace       = string
    service_account = string
    role_arn        = string
  }))
  default = {}
}

variable "log_types" {
  description = "Control-plane logs sent to CloudWatch."
  type        = list(string)
  default     = ["api", "audit", "authenticator"]
}

variable "log_retention_days" {
  description = "How long CloudWatch keeps the control-plane logs, in one of the values it takes (1, 3, 5, 7, 14, 30, 60, 90, ...)."
  type        = number
  default     = 90
}

variable "tags" {
  type    = map(string)
  default = {}
}
