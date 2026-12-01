variable "cluster_name" {
  description = "The hub's EKS cluster. aws-bootstrap's cluster_name, which its Pod Identity trusts name."
  type        = string
}

variable "kubernetes_version" {
  description = "1.36 where EKS offers it (the cells' placement policy is a MutatingAdmissionPolicy)."
  type        = string
}

variable "vpc_id" {
  description = "The installation's VPC. The module never makes a network."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnets in the VPC, across at least two Availability Zones: the cluster's and EFS's mount targets. The nodes go in node_subnet_id alone."
  type        = list(string)
}

variable "node_subnet_id" {
  description = "The one subnet, among subnet_ids, that every pool's nodes go in. afk-pg's, OpenBao's and Zot's disks, and a trial cell's, are EBS volumes in one zone, so a pool spanning zones can roll its nodes away from them (AFK-6127). Setting or changing it on a running hub replaces its node groups, so it waits for a window."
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
  description = "aws-bootstrap's eks_roles output, with efs_csi set: the hub's servers share a home on EFS."
  type = object({
    cluster            = string
    node               = string
    vpc_cni            = string
    ebs_csi            = string
    efs_csi            = string
    load_balancer      = string
    cluster_autoscaler = string
  })
}

variable "disks_key_arn" {
  description = "aws-bootstrap's disks key: the cluster's Secrets, its nodes' volumes and EFS."
  type        = string
}

variable "pools" {
  description = "The hub's node groups (eks-cluster's pools): an always-on one for the hub, its afk-pg and OpenBao, and any cell's pool in this cluster."
  type = map(object({
    instance_types = list(string)
    min_nodes      = optional(number, 1)
    max_nodes      = number
    burst          = optional(bool, false)
    ami_type       = optional(string, "AL2023_ARM_64_STANDARD")
    disk_size_gb   = optional(number, 64)
    labels         = optional(map(string), {})
    taints = optional(list(object({
      key    = string
      value  = string
      effect = optional(string, "NO_SCHEDULE")
    })), [])
  }))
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
  description = "afk's parts' Pod Identity associations: aws-bootstrap's pod_identities output, which names each role's namespace and service account."
  type = map(object({
    namespace       = string
    service_account = string
    role_arn        = string
  }))
  default = {}
}

variable "dns_zone_name" {
  description = "The hub's public zone: made here unless hosted_zone_id names it, then delegate it to the name servers this outputs. cert-manager answers DNS-01 in it, by aws-bootstrap's role."
  type        = string
}

variable "hosted_zone_id" {
  description = "dns_zone_name's zone where aws-bootstrap makes it (hosted_zone, its hosted_zone_id output), so it outlives the cluster and is delegated once. Null to make it here."
  type        = string
  default     = null
}

variable "door" {
  description = <<-EOT
    The hub's own records, once the chart's first install has made the door's
    Network Load Balancer (install.sh prints its name): each hostname in the
    chart's `hostnames` but zot, as a CNAME to `host`; and Zot's at its fixed
    ClusterIP, `zot_ip`, which only the cluster's nodes reach. None of the
    hostnames may be the zone's apex, which takes no CNAME. Null until then.
  EOT
  type = object({
    host      = string
    hostnames = list(string)
    zot       = optional(object({ hostname = string, ip = string }))
  })
  default = null

  validation {
    condition     = var.door == null || alltrue([for h in try(var.door.hostnames, []) : endswith(h, ".${var.dns_zone_name}")])
    error_message = "Every door hostname is a name under the zone, never its apex."
  }
}

variable "door_principals" {
  description = "Step ① (AFK-2148): the accounts whose interface endpoints may connect to the door, as `arn:aws:iam::<account>:root`, each cell's. Set with door, and the chart's door.internal, the door's NLB is fronted by an endpoint service. Empty: none."
  type        = list(string)
  default     = []
}

variable "bedrock_endpoint" {
  description = "Step ① (AFK-2148): a Bedrock runtime endpoint in the hub's VPC, for Check (aws-bedrock-endpoint): its subnets (aws-network's endpoint_subnet_ids), the roles it admits, and what they may invoke. Null: none, and Check reaches Bedrock's public endpoint."
  type = object({
    subnet_ids     = list(string)
    principal_arns = list(string)
    models = optional(list(string), [
      "arn:aws:bedrock:*::foundation-model/anthropic.*",
      "arn:aws:bedrock:*:*:inference-profile/*anthropic.*",
    ])
  })
  default = null
}

variable "bastion" {
  description = "A host with no way in, which people reach an internal door through by SSM port forwarding: a private subnet, and the bootstrap's bastion instance profile (aws-bootstrap's bastion_instance_profile). Null: none, where people reach the VPC over the installation's own network."
  type = object({
    subnet_id        = string
    instance_profile = string
  })
  default = null
}

variable "cells" {
  description = <<-EOT
    The cells in the hub's own cluster, for a one-cluster trial (AFK-811): each
    named in the zone at its Zot's fixed ClusterIP, and its environments under
    one wildcard at the `environments` Gateway's load balancer, once it has
    one. Its pool is an entry in `pools`. A cell in a cluster of its own is
    eks-cell's, which writes these records itself.
  EOT
  type = map(object({
    zot_ip   = string
    env_host = optional(string)
  }))
  default = {}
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

variable "efs_backups" {
  description = "AWS Backup's daily backups of the home file system: a throwaway hub turns them off, so a take-down leaves no recovery point behind."
  type        = bool
  default     = true
}
