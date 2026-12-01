output "terraform_role_arn" {
  description = "The role the account's Terraform job assumes: its job/spec.json's credential roleArn."
  value       = aws_iam_role.this["terraform"].arn
}

output "eks_roles" {
  description = "eks-hub's or eks-cell's roles input."
  value = {
    cluster            = aws_iam_role.this["cluster"].arn
    node               = aws_iam_role.this["node"].arn
    vpc_cni            = aws_iam_role.this["vpc_cni"].arn
    ebs_csi            = aws_iam_role.this["ebs_csi"].arn
    efs_csi            = var.efs ? aws_iam_role.this["efs_csi"].arn : null
    load_balancer      = aws_iam_role.this["load_balancer"].arn
    cluster_autoscaler = aws_iam_role.this["cluster_autoscaler"].arn
  }
}

output "pod_identities" {
  description = "eks-hub's or eks-cell's pod_identities input: each Pod Identity workload's role, for the namespace and service account its trust names."
  value = { for k, w in local.pods : k => {
    namespace       = w.namespace
    service_account = w.service_account
    role_arn        = aws_iam_role.this[k].arn
  } }
}

output "irsa_role_arns" {
  description = "Each IRSA workload's role, for its service account's eks.amazonaws.com/role-arn annotation. Empty until cluster_oidc_issuer_url is set."
  value       = { for k, w in local.irsa : k => aws_iam_role.this[k].arn }
}

output "workload_role_arns" {
  description = "Every workload's role, by key, whichever way it is assumed."
  value       = { for k in concat(keys(local.pods), keys(local.irsa)) : k => aws_iam_role.this[k].arn }
}

output "hosted_zone_id" {
  description = "The zone made here (hosted_zone), for eks-hub's hosted_zone_id; null where the root makes its own."
  value       = var.hosted_zone ? aws_route53_zone.this[0].zone_id : null
}

output "name_servers" {
  description = "Delegate the zone made here to these, at its parent: once, since it outlives the cluster."
  value       = var.hosted_zone ? aws_route53_zone.this[0].name_servers : null
}

output "secret_arns" {
  description = "Each secret made here, by key: where a person puts its value."
  value       = { for k, s in aws_secretsmanager_secret.this : k => s.arn }
}

output "cluster_access_role_arns" {
  description = "Each cluster_access role, by key: the root's access entries, and what a cluster user assumes."
  value       = { for k in keys(var.cluster_access) : k => aws_iam_role.this["access-${k}"].arn }
}

output "cluster_users" {
  description = "Each cluster user's name, by key, to mint its key for."
  value       = { for k, u in aws_iam_user.cluster : k => u.name }
}

output "bedrock_role_arn" {
  description = "The keyless Bedrock account's role, where made: the account's IAM role in afk."
  value       = var.bedrock_web_identity == null ? null : aws_iam_role.this["bedrock"].arn
}

output "record_writer_role_arns" {
  description = "Each record writer's role, for the other account's root to assume."
  value       = { for k, w in var.record_writers : k => aws_iam_role.this["records-${k}"].arn }
}

output "key_arns" {
  description = "The KMS keys: disks, state, and seal and backups where made."
  value       = local.key_arn
}

output "key_ids" {
  value = { for k, key in aws_kms_key.this : k => key.key_id }
}

output "state_bucket" {
  value = aws_s3_bucket.this["state"].bucket
}

output "backup_bucket" {
  value = var.backup_bucket == null ? null : aws_s3_bucket.this["backups"].bucket
}

output "bedrock_user" {
  description = "The user to mint the gateway's Bedrock key for, where made."
  value       = var.bedrock_invoker == null ? null : aws_iam_user.bedrock[0].name
}

output "trust_policies" {
  description = "Every role's trust, by key, as IAM gets it: what tests/trust.tftest.hcl reads."
  value       = { for k, r in aws_iam_role.this : k => r.assume_role_policy }
}

output "bastion_instance_profile" {
  description = "eks-hub's bastion.instance_profile, where bastion is on."
  value       = var.bastion ? aws_iam_instance_profile.bastion[0].name : null
}
