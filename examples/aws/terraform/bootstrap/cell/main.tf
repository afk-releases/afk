# An example AFK's bootstrap in its cell account (AFK-2144): a person's own
# apply, as in the hub account (../hub/main.tf), before or after the hub's:
# each names the other's roles and users by value, pinned by
# aws:PrincipalArn, so neither waits for the other. A cell keeps no backups
# and no seal, and its sessions' Bedrock calls are signed with a key for the
# user made here, which a person mints and puts in OpenBao (AFK-1078).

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
    key          = "bootstrap/terraform.tfstate"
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

variable "delivering_issuer_url" {
  description = "The OIDC issuer of the cluster the Terraform job runs in."
  type        = string
}

variable "hub_account_id" {
  description = "The hub account, whose deliverer and operator users reach this cluster through the roles made here."
  type        = string
}

variable "hub_records_role_arn" {
  description = "The hub account's records role for this cell (its bootstrap's record_writer_role_arns), which the cell's Terraform job assumes."
  type        = string
}

variable "bedrock_key_expires" {
  description = "When the Bedrock user's key stops working (RFC 3339): every long-lived key is bounded, and its expiry is in the register."
  type        = string
}

variable "bedrock_source_vpces" {
  description = "Step ① (AFK-2148): the hub root's and the cell root's bedrock_endpoint_id, once both are applied. The Bedrock user's calls are then refused anywhere but through them; a re-apply sets it, and again whenever either endpoint is remade."
  type        = list(string)
  default     = []
}

variable "budget_emails" {
  type = list(string)
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { afk = "example" }
  }
}

module "bootstrap" {
  source = "../../../afk/deploy/terraform/modules/aws-bootstrap"

  name         = "afk-example-cell"
  cluster_name = "afk-example-cell"

  terraform = {
    issuer_url          = var.delivering_issuer_url
    subject             = "system:serviceaccount:afk-terraform-example:terraform"
    state_prefixes      = ["cell/"]
    assumable_role_arns = [var.hub_records_role_arn]
  }

  state_bucket_name = "afk-example-cell-tfstate"
  bedrock_invoker   = { expires = var.bedrock_key_expires }

  # Step ② (AFK-2149): the cell's Zot mirrors public registries through this
  # account's pull-through cache, and its agent trades the CodeArtifact
  # domain's token for its gateway, each as its own Pod Identity role, which
  # the cell root associates (its pod_identities). The service accounts are
  # the cell chart's, in the cell's namespace, afk-cell-<name>.
  workloads = {
    zot   = { namespace = "afk-cell-example", service_account = "afk-cell-zot", ecr_pull = true }
    agent = { namespace = "afk-cell-example", service_account = "afk-cell-agent", codeartifact = true }
  }
  # The nodes, and Zot, make a cached repository on an image's first pull.
  ecr_pull_through = values(module.registries.prefixes)
  # Its model calls only through the closed network's endpoints (step ①).
  bedrock_source_vpces = var.bedrock_source_vpces

  # The hub account's users reach this cluster's API as these roles, each an
  # access entry in the cell root (../../cell).
  cluster_access = { for k in ["deliverer", "operator"] : k => {
    principal_arns = ["arn:aws:iam::${var.hub_account_id}:user/afk/afk-example-hub/afk-example-hub-${k}"]
  } }

  budget = {
    amount = 100 # USD a month: this account's share of the installation's ceiling
    emails = var.budget_emails
  }

  tags = { afk = "example" }
}

# Step ② (AFK-2149): the packages and images the cell's sessions, checks,
# builds and nodes read, in this account: CodeArtifact and ECR's pull-through
# cache, which outlive every rebuild. ECR takes no Docker Hub or ghcr.io rule
# without a token, so a person puts each upstream's read-only token in the
# secret named for it (upstream_secrets), once:
#   aws secretsmanager put-secret-value --secret-id <secret> \
#     --secret-string '{"username":"<user>","accessToken":"<token>"}'
module "registries" {
  source = "../../../afk/deploy/terraform/modules/aws-registries"

  name         = "afk-example-cell"
  codeartifact = true
  tags         = { afk = "example" }
}

output "terraform_role_arn" {
  value = module.bootstrap.terraform_role_arn
}

output "eks_roles" {
  value = module.bootstrap.eks_roles
}

output "key_arns" {
  value = module.bootstrap.key_arns
}

output "cluster_access_role_arns" {
  value = module.bootstrap.cluster_access_role_arns
}

output "bedrock_user" {
  value = module.bootstrap.bedrock_user
}

output "pod_identities" {
  value = module.bootstrap.pod_identities
}

output "image_registry" {
  description = "cell.env's AFK_IMAGE_MIRROR."
  value       = module.registries.registry
}

output "zot_mirrors" {
  description = "cells/example/values.yaml's zot.mirrors."
  value       = module.registries.mirrors
}

output "codeartifact" {
  description = "cells/example/values.yaml's registries.codeartifact, with the domain's assets bucket beside it."
  value       = module.registries.codeartifact
}

output "upstream_secrets" {
  value = module.registries.upstream_secrets
}
