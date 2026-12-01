# An example AFK's hub root on AWS (AFK-2144): its network (the part an
# enterprise replaces with its own), its EKS cluster and node groups, EFS for
# the servers' shared home, and its Route 53 zone. The modules are afk's, at
# the commit ../../afk.commit names: afk's terraform-job delivery packs them
# beside this root under afk/ (AFK-1049).
#
# Applied by the hub's Terraform job (job/), as the role the hub account's
# bootstrap (../bootstrap/hub) makes for it, from a landed commit. Every role
# here is that bootstrap's, by value from its outputs: this root makes no IAM.
#
# For a one-account trial, the cell runs in this cluster instead of an
# account of its own: trial.tfvars adds its pool and its records.
#
# The network is closed (step ①, AFK-2148): the cluster's API is private, the
# door's NLB is internal (hub/values.yaml's door.internal), and once
# door_host is set an endpoint service fronts it for the cell's account alone.
# Check reaches Bedrock through an endpoint in this VPC. People reach the
# board over your own network into the VPC.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.70"
    }
  }

  backend "s3" {
    bucket       = "afk-example-hub-tfstate"
    key          = "hub/terraform.tfstate"
    region       = "eu-west-2"
    encrypt      = true
    kms_key_id   = "alias/afk-example-hub-state"
    use_lockfile = true
  }
}

variable "region" {
  type = string
}

variable "account_id" {
  description = "The hub account: the provider refuses any other."
  type        = string
}

variable "roles" {
  description = "The hub bootstrap's eks_roles output."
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

variable "pod_identities" {
  description = "The hub bootstrap's pod_identities output."
  type = map(object({
    namespace       = string
    service_account = string
    role_arn        = string
  }))
}

variable "disks_key_arn" {
  description = "The hub bootstrap's key_arns.disks."
  type        = string
}

variable "hosted_zone_id" {
  description = "The hub bootstrap's hosted_zone_id: the zone outlives the cluster, delegated once."
  type        = string
}

variable "door_host" {
  description = "The door's Network Load Balancer, as deploy/hub/install.sh prints it after the chart's first install: the hub's hostnames name it. Null before."
  type        = string
  default     = null
}

variable "admins" {
  description = "IAM roles that administer the cluster: the hub bootstrap's cluster_access roles (the delivering board's helm deliverer, and operators')."
  type        = map(string)
}

variable "endpoint_public_access_cidrs" {
  description = "Where the cluster's API is reached from outside the VPC. Empty, the default, keeps it private: the board delivers to its own cluster from inside it."
  type        = list(string)
  default     = []
}

variable "cell_account_ids" {
  description = "The cells' accounts, whose interface endpoints may connect to the door's endpoint service."
  type        = list(string)
  default     = []
}

variable "bedrock_principal_arns" {
  description = "The roles or users whose Bedrock calls the hub's Bedrock endpoint admits: each Bedrock account's, which Check signs as."
  type        = list(string)
}

variable "cell_pools" {
  description = "A one-account trial's cells' pools, in this cluster (trial.tfvars)."
  type = map(object({
    instance_types = list(string)
    max_nodes      = number
  }))
  default = {}
}

variable "cells" {
  description = "A one-account trial's cells' records (trial.tfvars): Zot's fixed ClusterIP, and the environments' load balancer once it has one."
  type = map(object({
    zot_ip   = string
    env_host = optional(string)
  }))
  default = {}
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { afk = "example" }
  }
}

module "network" {
  source = "../../afk/deploy/terraform/modules/aws-network"

  name               = "afk-example-hub"
  cidr               = "10.40.0.0/16"
  availability_zones = ["${var.region}a", "${var.region}b", "${var.region}c"]
  cluster_names      = ["afk-example"]
}

module "hub" {
  source = "../../afk/deploy/terraform/modules/eks-hub"

  cluster_name                 = "afk-example"
  kubernetes_version           = "1.36"
  vpc_id                       = module.network.vpc_id
  subnet_ids                   = module.network.private_subnet_ids
  node_subnet_id               = module.network.private_subnet_ids[0]
  endpoint_public_access_cidrs = var.endpoint_public_access_cidrs
  roles                        = var.roles
  disks_key_arn                = var.disks_key_arn
  pod_identities               = var.pod_identities
  dns_zone_name                = "afk.example.com"
  hosted_zone_id               = var.hosted_zone_id

  # One always-on Graviton node, where the hub, its afk-pg, OpenBao and, in a
  # trial, each cell's agent and Zot run; and each trial cell's own pool, from
  # zero, tainted so nothing else lands there. Every pool's nodes go in
  # node_subnet_id, the first zone's subnet, beside their EBS disks.
  pools = merge(
    {
      system = { instance_types = ["r7g.xlarge"], min_nodes = 1, max_nodes = 1 }
    },
    { for name, p in var.cell_pools : "cell${name}" => {
      instance_types = p.instance_types
      max_nodes      = p.max_nodes
      burst          = true
      disk_size_gb   = 128
      labels         = { "afk.dev-squad.com/cell" = name }
      taints         = [{ key = "afk.dev-squad.com/cell", value = name }]
    } },
  )
  cells = var.cells

  # The chart's hostnames (../../hub/values.yaml) but the apex, at the door.
  door = var.door_host == null ? null : {
    host      = var.door_host
    hostnames = [for h in ["hub", "machines", "designs", "join", "issuer"] : "${h}.afk.example.com"]
    zot       = { hostname = "zot.afk.example.com", ip = "172.20.200.20" }
  }

  access_entries = local.access_entries

  # Step ①: the door behind PrivateLink for the cells' accounts, and Check's
  # Bedrock calls through this VPC's own endpoint.
  door_principals = [for id in var.cell_account_ids : "arn:aws:iam::${id}:root"]
  bedrock_endpoint = {
    subnet_ids     = module.network.endpoint_subnet_ids
    principal_arns = var.bedrock_principal_arns
  }

  tags = { afk = "example" }
}

output "cluster_name" {
  value = module.hub.cluster_name
}

output "oidc_issuer_url" {
  value = module.hub.oidc_issuer_url
}

output "vpc_id" {
  value = module.network.vpc_id
}

output "vpc_cidr" {
  value = module.network.vpc_cidr
}

output "nat_public_ips" {
  value = module.network.nat_public_ips
}

output "hosted_zone_id" {
  value = module.hub.hosted_zone_id
}

output "name_servers" {
  value = module.hub.name_servers
}

output "efs_file_system_id" {
  value = module.hub.efs_file_system_id
}

output "door_endpoint_service_name" {
  description = "The cell root's door_endpoint_service_name, once door_host is set."
  value       = module.hub.door_endpoint_service_name
}

output "bedrock_endpoint_id" {
  description = "One of the cell bootstrap's bedrock_source_vpces."
  value       = module.hub.bedrock_endpoint_id
}
