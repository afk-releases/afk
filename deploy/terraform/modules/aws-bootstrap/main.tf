# An AFK's bootstrap in one AWS account (AFK-2144), applied by a person as
# themselves, once per account (the hub's, each cell's). It holds whatever
# grants power, keeps a secret or sets the spend line, so the account's
# Terraform job, which runs as the role made here, never can:
#
# - keys.tf: the KMS keys (OpenBao's seal, disks, state, backups);
# - buckets.tf: the state bucket and the backup bucket;
# - roles.tf: every IAM role and user the installation has, and the OIDC
#   providers their trusts name. Nothing else in afk's AWS modules makes IAM,
#   and the landing's `terraform` check fails any that does;
# - zone.tf: the public zone, where it should outlive the cluster;
# - secrets.tf: what a person puts once, for every rebuild to take back;
# - budget.tf: the account's spend ceiling.
#
# Nothing here names a cluster's own OIDC issuer unless a workload is IRSA's:
# Pod Identity's trusts name the cluster, namespace and service account, so a
# cluster rebuilt under the same name needs no new apply (AFK-2146).
#
# Every policy is written with jsonencode rather than aws_iam_policy_document,
# so the module's tests read each trust as it will be sent.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account   = data.aws_caller_identity.current.account_id
  partition = data.aws_partition.current.partition
  region    = data.aws_region.current.region
  path      = "/afk/${var.name}/"
}
