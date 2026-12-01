# An example AFK's cell root on AWS (AFK-2144): the cell's network (the part
# an enterprise replaces), its EKS cluster in an account of its own, and its
# records in the hub's zone, written through aws.hub_zone as the records role
# the hub account's bootstrap pins to this root's Terraform role.
#
# Applied by the cell's Terraform job (job/), as the role the cell account's
# bootstrap (../bootstrap/cell) makes for it, from a landed commit. Every role
# here is that bootstrap's, by value: this root makes no IAM.
#
# The network is closed (step ①, AFK-2148): the cluster's API opens only to
# the hub's NAT addresses, which deliver to it; the agent reaches the hub's
# door through PrivateLink at its usual names, once the hub root has made the
# endpoint service; and the gateway reaches Bedrock through this VPC's own
# endpoint, in the endpoints range cells/example/values.yaml admits.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.70"
    }
  }

  backend "s3" {
    bucket       = "afk-example-cell-tfstate"
    key          = "cell/terraform.tfstate"
    region       = "eu-west-2"
    encrypt      = true
    kms_key_id   = "alias/afk-example-cell-state"
    use_lockfile = true
  }
}

variable "region" {
  type = string
}

variable "account_id" {
  description = "The cell account: the provider refuses any other."
  type        = string
}

variable "hub_account_id" {
  type = string
}

variable "hub_records_role_arn" {
  description = "The hub bootstrap's record_writer_role_arns.example."
  type        = string
}

variable "hub_zone_id" {
  description = "The hub root's hosted_zone_id."
  type        = string
}

variable "roles" {
  description = "The cell bootstrap's eks_roles output."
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

variable "pod_identities" {
  description = "The cell bootstrap's pod_identities output: the cell's Zot and agent (step ②)."
  type = map(object({
    namespace       = string
    service_account = string
    role_arn        = string
  }))
  default = {}
}

variable "disks_key_arn" {
  description = "The cell bootstrap's key_arns.disks."
  type        = string
}

variable "admins" {
  description = "IAM roles that administer the cluster: the cell bootstrap's cluster_access roles (the delivering board's helm deliverer, and operators')."
  type        = map(string)
}

variable "endpoint_public_access_cidrs" {
  description = "Where the cluster's API is reached from outside the VPC: the hub root's nat_public_ips, as /32s, since the hub delivers to this cluster."
  type        = list(string)
}

variable "door_endpoint_service_name" {
  description = "The hub root's door_endpoint_service_name, once it has one. Null before: the agent can't reach the door until it is set."
  type        = string
  default     = null
}

variable "bedrock_principal_arns" {
  description = "The roles or users the gateway signs Bedrock calls as: the cell's Bedrock endpoint admits them alone."
  type        = list(string)
}

variable "zot_ip" {
  description = "The cell's Zot's fixed ClusterIP (cells/example/values.yaml)."
  type        = string
}

variable "env_host" {
  description = "The cell's `environments` Gateway's load balancer, once the cell chart has made it."
  type        = string
  default     = null
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { afk = "example" }
  }
}

provider "aws" {
  alias               = "hub_zone"
  region              = var.region
  allowed_account_ids = [var.hub_account_id]
  assume_role {
    role_arn     = var.hub_records_role_arn
    session_name = "afk-example-cell"
  }
}

module "network" {
  source = "../../afk/deploy/terraform/modules/aws-network"

  name               = "afk-example-cell"
  cidr               = "10.41.0.0/16"
  availability_zones = ["${var.region}a", "${var.region}b", "${var.region}c"]
  cluster_names      = ["afk-example-cell"]
}

module "cell" {
  source = "../../afk/deploy/terraform/modules/eks-cell"
  providers = {
    aws      = aws
    aws.zone = aws.hub_zone
  }

  name                         = "example"
  cluster_name                 = "afk-example-cell"
  kubernetes_version           = "1.36"
  vpc_id                       = module.network.vpc_id
  subnet_ids                   = module.network.private_subnet_ids
  endpoint_public_access_cidrs = var.endpoint_public_access_cidrs
  roles                        = var.roles
  pod_identities               = var.pod_identities
  disks_key_arn                = var.disks_key_arn
  # Every pool's nodes in the first zone, where the cell's EBS volumes are.
  node_subnet_id = module.network.private_subnet_ids[0]

  # The cell's agent, Zot and gateway, and the cluster's add-ons.
  always_on = { instance_types = ["m7g.large"] }
  # Its BuildKit and its clients' sessions and checks, from zero.
  cell_pool = { instance_types = ["m7g.xlarge"], max_nodes = 2 }

  access_entries = local.access_entries

  zone     = { id = var.hub_zone_id, name = "afk.example.com" }
  zot_ip   = var.zot_ip
  env_host = var.env_host

  # Step ①: the door's names the agent dials (cells/example/values.yaml's
  # hub.machines and hub.join), through PrivateLink; and Bedrock through the
  # endpoints range.
  door_endpoint = var.door_endpoint_service_name == null ? null : {
    service_name = var.door_endpoint_service_name
    subnet_ids   = module.network.endpoint_subnet_ids
    hostnames    = ["machines.afk.example.com", "join.afk.example.com"]
  }
  bedrock_endpoint = {
    subnet_ids     = module.network.endpoint_subnet_ids
    principal_arns = var.bedrock_principal_arns
  }

  tags = { afk = "example" }
}

output "cluster_name" {
  value = module.cell.cluster_name
}

output "oidc_issuer_url" {
  value = module.cell.oidc_issuer_url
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

output "zot_host" {
  value = module.cell.zot_host
}

output "endpoints_cidr" {
  description = "cells/example/values.yaml's network.endpointCidrs."
  value       = module.network.endpoints_cidr
}

output "bedrock_endpoint_id" {
  description = "One of the cell bootstrap's bedrock_source_vpces."
  value       = module.cell.bedrock_endpoint_id
}
