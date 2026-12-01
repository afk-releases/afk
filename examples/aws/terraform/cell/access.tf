# Who reaches the cluster's API (AFK-11115): each of var.admins, with EKS's
# cluster admin policy cluster-wide. Apart from main.tf so .afk/guardrails.yaml
# holds every cloud grant of access to the cluster and nothing more.
locals {
  access_entries = { for name, arn in var.admins : name => { principal_arn = arn, policy = "AmazonEKSClusterAdminPolicy" } }
}
