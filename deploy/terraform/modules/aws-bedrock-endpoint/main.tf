# Bedrock's runtime through an interface endpoint of the installation's own
# VPC (step ①, AFK-2148), so no model call leaves for Bedrock's public
# endpoint. Private DNS answers Bedrock's regional name with the endpoint's
# addresses, so whatever calls Bedrock in this VPC, a cell's gateway or the
# hub's Check, goes through it unchanged. The endpoint's policy admits only
# the roles named, and only their invoke actions on the models named; the
# roles' own policies require aws:SourceVpce, which names this endpoint's id.
# Used by eks-hub and eks-cell, each in its own account's VPC.

data "aws_region" "this" {}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-bedrock-"
  # EC2 takes only a-z, A-Z, 0-9, spaces and ._-:/()#,@[]+=&;{}!$* here.
  description = "HTTPS to the Bedrock runtime endpoint, from the cluster only"
  vpc_id      = var.vpc_id
  tags        = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "this" {
  security_group_id            = aws_security_group.this.id
  referenced_security_group_id = var.client_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_endpoint" "this" {
  vpc_id              = var.vpc_id
  service_name        = "com.amazonaws.${data.aws_region.this.region}.bedrock-runtime"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = var.subnet_ids
  security_group_ids  = [aws_security_group.this.id]
  private_dns_enabled = true

  # By aws:PrincipalArn, since a role's sessions (Roles Anywhere's, a web
  # identity's) are its assumed-role ARNs, which the condition reads as the
  # role's own; the role may be in another account, as ③'s may.
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "InvokeNamedRoles"
      Effect    = "Allow"
      Principal = "*"
      Action    = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      Resource  = var.models
      Condition = { ArnEquals = { "aws:PrincipalArn" = var.principal_arns } }
    }]
  })

  tags = merge(var.tags, { Name = "${var.name}-bedrock-runtime" })
}
