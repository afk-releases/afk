# The account's KMS keys, each rotated yearly. Each key policy delegates to
# the account's IAM, so a role reaches a key only where roles.tf grants it;
# the disks key also lets Auto Scaling encrypt the nodes' volumes it launches.

locals {
  keys = merge(
    {
      disks = "The cluster's Secrets, its nodes' volumes, EBS volumes and EFS"
      state = "Terraform state"
    },
    { for k, v in { seal = "OpenBao's auto-unseal" } : k => v if var.seal_key },
    { for k, v in { backups = "Backups" } : k => v if var.backup_bucket != null },
    { for k, v in { secrets = "Secrets Manager's secrets" } : k => v if length(var.secrets) > 0 },
  )

  account_root = {
    Sid       = "AccountIAM"
    Effect    = "Allow"
    Principal = { AWS = "arn:${local.partition}:iam::${local.account}:root" }
    Action    = "kms:*"
    Resource  = "*"
  }
  autoscaling = "arn:${local.partition}:iam::${local.account}:role/aws-service-role/autoscaling.amazonaws.com/AWSServiceRoleForAutoScaling"
}

resource "aws_kms_key" "this" {
  for_each                = local.keys
  description             = "${var.name}: ${each.value}"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [local.account_root],
      [for s in [
        {
          Sid       = "AutoScalingVolumes"
          Effect    = "Allow"
          Principal = { AWS = local.autoscaling }
          Action    = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:DescribeKey"]
          Resource  = "*"
        },
        {
          Sid       = "AutoScalingGrants"
          Effect    = "Allow"
          Principal = { AWS = local.autoscaling }
          Action    = "kms:CreateGrant"
          Resource  = "*"
          Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } }
        },
      ] : s if each.key == "disks"],
    )
  })

  tags = var.tags

  depends_on = [aws_iam_service_linked_role.this]
}

resource "aws_kms_alias" "this" {
  for_each      = local.keys
  name          = "alias/${var.name}-${each.key}"
  target_key_id = aws_kms_key.this[each.key].key_id
}
