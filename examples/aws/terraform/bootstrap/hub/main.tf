# An example AFK's bootstrap in its hub account (AFK-2144).
#
# Only a person applies this, in their own terminal (CloudShell will do),
# signed in to the hub account as themselves, at a landed commit. It holds
# whatever grants power, keeps a secret or sets the spend line, so the hub's
# Terraform job, which runs as the role made here, never can. It is applied
# again only when a role changes: no trust here names the cluster's own issuer,
# and the zone is made here, so the hub's cluster can be rebuilt with no
# person (AFK-2146).
#
# Its state is the state bucket's bootstrap/ prefix, which the Terraform job
# can't reach. The very first apply makes that bucket, so run it with
# `terraform init -backend=false` and local state, then `terraform init
# -migrate-state` to move the state in.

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
    key          = "bootstrap/terraform.tfstate"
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

variable "delivering_issuer_url" {
  description = "The OIDC issuer of the cluster the Terraform job runs in: the hub's own cluster's once the hub delivers itself, or another board's."
  type        = string
}

variable "terraform_service_account" {
  description = "The hub root's Terraform job's service account on that cluster, \"namespace/name\": the only subject its role trusts. A namespace of the hub root's own, never one another root's job runs in: a delivering board's own hub root runs as afk-terraform/terraform, the hub chart's terraformJob default, and a role trusting that account would trust both."
  type        = string
  default     = "afk-terraform-example-hub/terraform"
}

variable "cell_terraform_role_arn" {
  description = "The cell account's Terraform role (its bootstrap's terraform_role_arn, which can be named before it exists), which may write the cell's records in the hub's zone. Empty for a one-account trial."
  type        = string
  default     = ""
}

variable "cell_access_role_arns" {
  description = "The cell account's cluster_access roles (its bootstrap's cluster_access_role_arns), which this account's users may assume to reach the cell's cluster. Empty for a one-account trial."
  type        = map(string)
  default     = {}
}

variable "access_expires" {
  description = "When the deliverer's and operator's keys stop working (RFC 3339): each long-lived key is bounded, and its expiry is in the register."
  type        = string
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

  name         = "afk-example-hub"
  cluster_name = "afk-example"

  terraform = {
    issuer_url     = var.delivering_issuer_url
    subject        = "system:serviceaccount:${replace(var.terraform_service_account, "/", ":")}"
    state_prefixes = ["hub/"]
  }

  state_bucket_name = "afk-example-hub-tfstate"
  backup_bucket     = { name = "afk-example-hub-backups", retention_days = 30 }
  seal_key          = true
  efs               = true
  dns_zone_name     = "afk.example.com"
  hosted_zone       = true

  # The service accounts are the charts' (AFK-2143), which may move them:
  # change them here and a person applies. Each is Pod Identity's, so no
  # trust names a cluster's issuer and a cluster made again needs no apply
  # here (AFK-2146); the hub root associates them (its pod_identities).
  workloads = {
    # OpenBao's seal plugin, and its snapshot and restore
    # (afk/deploy/hub/openbao/values-aws.yaml).
    openbao      = { namespace = "openbao", service_account = "openbao", identity = "pod_identity", seal = true, backup_prefix = "openbao-example-hub/" }
    cert_manager = { namespace = "cert-manager", service_account = "cert-manager", dns = true }
    # afk-pg's WAL and base backups, by CloudNativePG's Barman Cloud plugin.
    pg_backup = { namespace = "afk", service_account = "afk-pg", identity = "pod_identity", backup_prefix = "example-hub/", backup_head = true }
    # The restore drill's (afk/deploy/hub/restore-drill.sh): read only.
    pg_restore_drill = { namespace = "afk-restore-drill", service_account = "afk-pg-drill", identity = "pod_identity", backup_read_prefix = "example-hub/", backup_head = true }
  }

  # Step ② (AFK-2149): the nodes make a cached repository on an image's
  # first pull through this account's own cache.
  ecr_pull_through = values(module.registries.prefixes)

  record_writers = { for name, w in {
    example = { principal_arn = var.cell_terraform_role_arn, suffixes = ["example.afk.example.com"] }
  } : name => w if var.cell_terraform_role_arn != "" }

  # How a helm delivery and an operator's kubectl reach the clusters: a user
  # each, whose key a person mints, assuming this account's role (an access
  # entry on the hub's cluster) or the cell account's. afk builds the
  # kubeconfig from DescribeCluster at each run, so a rebuild needs nothing.
  cluster_access = {
    deliverer = { principal_arns = ["arn:aws:iam::${var.account_id}:user/afk/afk-example-hub/afk-example-hub-deliverer"] }
    operator  = { principal_arns = ["arn:aws:iam::${var.account_id}:user/afk/afk-example-hub/afk-example-hub-operator"] }
  }
  cluster_users = { for k in ["deliverer", "operator"] : k => {
    role_arns = compact(["arn:aws:iam::${var.account_id}:role/afk/afk-example-hub/afk-example-hub-access-${k}", lookup(var.cell_access_role_arns, k, "")])
    expires   = var.access_expires
  } }

  budget = {
    amount = 150 # USD a month: this account's share of the installation's ceiling
    emails = var.budget_emails
  }

  tags = { afk = "example" }
}

# Step ② (AFK-2149): the hub's own images through ECR's pull-through cache in
# this account, which outlives every rebuild. A person puts each upstream's
# read-only token in the secret named for it (upstream_secrets), once, as
# in the cell account (../cell/main.tf).
module "registries" {
  source = "../../../afk/deploy/terraform/modules/aws-registries"

  name = "afk-example-hub"
  tags = { afk = "example" }
}

output "terraform_role_arn" {
  value = module.bootstrap.terraform_role_arn
}

output "eks_roles" {
  value = module.bootstrap.eks_roles
}

output "pod_identities" {
  value = module.bootstrap.pod_identities
}

output "irsa_role_arns" {
  value = module.bootstrap.irsa_role_arns
}

output "hosted_zone_id" {
  value = module.bootstrap.hosted_zone_id
}

output "name_servers" {
  value = module.bootstrap.name_servers
}

output "cluster_access_role_arns" {
  value = module.bootstrap.cluster_access_role_arns
}

output "cluster_users" {
  value = module.bootstrap.cluster_users
}

output "record_writer_role_arns" {
  value = module.bootstrap.record_writer_role_arns
}

output "key_arns" {
  value = module.bootstrap.key_arns
}

output "key_ids" {
  value = module.bootstrap.key_ids
}

output "backup_bucket" {
  value = module.bootstrap.backup_bucket
}

output "image_registry" {
  description = "hub.env's AFK_IMAGE_MIRROR."
  value       = module.registries.registry
}

output "upstream_secrets" {
  value = module.registries.upstream_secrets
}
