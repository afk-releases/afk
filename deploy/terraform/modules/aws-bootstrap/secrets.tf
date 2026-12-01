# What a person puts once so a rebuilt cluster needs no person (AFK-2146):
# each secret made here empty, under the secrets key, and read only by the
# workloads whose `secrets` name it (roles.tf). Terraform never holds a value:
# a person puts one with `aws secretsmanager put-secret-value`, so none is in
# state.

resource "aws_secretsmanager_secret" "this" {
  for_each                = var.secrets
  name                    = "${var.name}/${each.key}"
  description             = each.value.description
  kms_key_id              = aws_kms_key.this["secrets"].arn
  recovery_window_in_days = 7
  tags                    = var.tags
}
