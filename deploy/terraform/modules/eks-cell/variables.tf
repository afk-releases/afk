variable "name" {
  description = "The cell's name: its pool's label and taint, and its records under the hub's zone."
  type        = string
}

variable "cluster_name" {
  description = "The cell's EKS cluster. aws-bootstrap's cluster_name in the cell's account, which its Pod Identity trusts name."
  type        = string
}

variable "kubernetes_version" {
  description = "1.36 where EKS offers it: the cell's placement policy is a MutatingAdmissionPolicy, and its fence falls back to a webhook below it."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnets in the cell's VPC, across at least two Availability Zones. The module never makes a network."
  type        = list(string)
}

variable "vpc_id" {
  description = "The cell's VPC, where step ①'s endpoints and private zones go. Needed with door_endpoint or bedrock_endpoint."
  type        = string
  default     = null
}

variable "node_subnet_id" {
  description = "The one subnet, among subnet_ids, that every pool's nodes go in. Zot's, the agent's and BuildKit's disks are EBS volumes in one zone, so a pool spanning zones can roll its nodes away from them, and Cluster Autoscaler can't aim a scale-up at a zone (AFK-5552)."
  type        = string

  validation {
    condition     = contains(var.subnet_ids, var.node_subnet_id)
    error_message = "node_subnet_id is one of subnet_ids."
  }
}

variable "endpoint_public_access_cidrs" {
  description = "Where the cluster's API may be reached from outside the VPC. Empty keeps it private."
  type        = list(string)
  default     = []
}

variable "roles" {
  description = "aws-bootstrap's eks_roles output, from the cell's account."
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

variable "disks_key_arn" {
  description = "aws-bootstrap's disks key in the cell's account: the cluster's Secrets and its nodes' volumes."
  type        = string
}

variable "always_on" {
  description = "The always-on pool, untainted: the cell's agent, its Zot, its gateway and the cluster's add-ons."
  type = object({
    instance_types = list(string)
    nodes          = optional(number, 1)
    ami_type       = optional(string, "AL2023_ARM_64_STANDARD")
    disk_size_gb   = optional(number, 64)
  })
}

variable "cell_pool" {
  description = "The cell's own pool, from zero, tainted so only its BuildKit and its clients' sessions and checks land there."
  type = object({
    instance_types = list(string)
    max_nodes      = number
    ami_type       = optional(string, "AL2023_ARM_64_STANDARD")
    disk_size_gb   = optional(number, 128)
  })
}

variable "burst" {
  description = "Further burst pools, from zero, keyed by a short name, each with the labels and taints that place work on it."
  type = map(object({
    instance_types = list(string)
    max_nodes      = number
    ami_type       = optional(string, "AL2023_ARM_64_STANDARD")
    disk_size_gb   = optional(number, 128)
    labels         = optional(map(string), {})
    taints = optional(list(object({
      key    = string
      value  = string
      effect = optional(string, "NO_SCHEDULE")
    })), [])
  }))
  default = {}
}

variable "access_entries" {
  description = "Who reaches the cluster's API, each with an EKS access policy, cluster-wide."
  type = map(object({
    principal_arn = string
    policy        = string
  }))
  default = {}
}

variable "pod_identities" {
  description = "The cell's parts' Pod Identity associations, from aws-bootstrap's pod_identities output in the cell's account."
  type = map(object({
    namespace       = string
    service_account = string
    role_arn        = string
  }))
  default = {}
}

variable "zone" {
  description = "The hub's zone, which aws.zone reaches: its id and name."
  type = object({
    id   = string
    name = string
  })
}

variable "zot_ip" {
  description = "The cell's Zot's fixed ClusterIP (the cell's values), which its nodes pull from over TLS."
  type        = string
}

variable "env_host" {
  description = "The load balancer of the cell's `environments` Gateway, once it has one; null until then."
  type        = string
  default     = null
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "log_retention_days" {
  description = "How long CloudWatch keeps the control-plane logs (eks-cluster's log_retention_days)."
  type        = number
  default     = 90
}

variable "door_endpoint" {
  description = <<-EOT
    Step ① (AFK-2148): the hub's door through PrivateLink. service_name is
    eks-hub's door_endpoint_service_name; subnet_ids the VPC's endpoints
    subnets (aws-network's endpoint_subnet_ids); hostnames the door names the
    cell's agent dials (its values' hub.machines and hub.join, as hostnames),
    each answered in this VPC by a private zone of its own. Null: the agent
    reaches the door at its public address.
  EOT
  type = object({
    service_name = string
    subnet_ids   = list(string)
    hostnames    = list(string)
  })
  default = null

  validation {
    condition     = var.door_endpoint == null || var.vpc_id != null
    error_message = "door_endpoint needs vpc_id."
  }
}

variable "bedrock_endpoint" {
  description = "Step ① (AFK-2148): a Bedrock runtime endpoint in the cell's VPC (aws-bedrock-endpoint), which the gateway's calls take: its subnets (aws-network's endpoint_subnet_ids), the roles it admits, and what they may invoke. Null: none, and the gateway reaches Bedrock's public endpoint."
  type = object({
    subnet_ids     = list(string)
    principal_arns = list(string)
    models = optional(list(string), [
      "arn:aws:bedrock:*::foundation-model/anthropic.*",
      "arn:aws:bedrock:*:*:inference-profile/*anthropic.*",
    ])
  })
  default = null

  validation {
    condition     = var.bedrock_endpoint == null || var.vpc_id != null
    error_message = "bedrock_endpoint needs vpc_id."
  }
}
