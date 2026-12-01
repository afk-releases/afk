# An AFK's hub on EKS (AFK-2144): its cluster (eks-cluster), EFS for the
# servers' shared home, and its Route 53 zone, unless aws-bootstrap holds the
# zone so that it outlives the cluster (hosted_zone_id). It takes the
# account's provider, VPC and subnets, and every role from aws-bootstrap: it
# makes no VPC or subnet and no IAM. The cluster spans every subnet, and every
# pool's nodes go in node_subnet_id's zone alone, beside the hub's EBS disks
# (AFK-6127). Step ① (AFK-2148) adds what closes the network: the door's
# endpoint service, a Bedrock endpoint, and a bastion.

module "cluster" {
  source = "../eks-cluster"

  cluster_name                 = var.cluster_name
  kubernetes_version           = var.kubernetes_version
  subnet_ids                   = var.subnet_ids
  endpoint_public_access_cidrs = var.endpoint_public_access_cidrs
  roles                        = var.roles
  secrets_key_arn              = var.disks_key_arn
  pools                        = { for k, p in var.pools : k => merge(p, { subnet_ids = [var.node_subnet_id] }) }
  access_entries               = var.access_entries
  pod_identities               = var.pod_identities
  log_retention_days           = var.log_retention_days
  tags                         = var.tags
}

resource "aws_route53_zone" "this" {
  count = var.hosted_zone_id == null ? 1 : 0
  name  = var.dns_zone_name
  tags  = var.tags
}

locals {
  zone_id = var.hosted_zone_id == null ? aws_route53_zone.this[0].zone_id : var.hosted_zone_id
}

# The servers' shared home: encrypted under the disks key, reached only from
# the cluster's nodes, over TLS (the EFS CSI driver mounts with tls).
resource "aws_efs_file_system" "home" {
  creation_token   = "${var.cluster_name}-home"
  encrypted        = true
  kms_key_id       = var.disks_key_arn
  performance_mode = "generalPurpose"
  throughput_mode  = "elastic"

  lifecycle_policy {
    transition_to_ia = "AFTER_30_DAYS"
  }

  tags = merge(var.tags, { Name = "${var.cluster_name}-home" })
}

resource "aws_efs_backup_policy" "home" {
  file_system_id = aws_efs_file_system.home.id
  backup_policy {
    status = var.efs_backups ? "ENABLED" : "DISABLED"
  }
}

resource "aws_security_group" "efs" {
  name_prefix = "${var.cluster_name}-efs-"
  # EC2 takes only a-z, A-Z, 0-9, spaces and ._-:/()#,@[]+=&;{}!$* here.
  description = "NFS to the hub EFS, from the cluster nodes only"
  vpc_id      = var.vpc_id
  tags        = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "efs" {
  security_group_id            = aws_security_group.efs.id
  referenced_security_group_id = module.cluster.cluster_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 2049
  to_port                      = 2049
}

# Keyed by the subnet's place in the list, not its id: a VPC made in the same
# apply has ids known only after it, and for_each needs its keys at plan.
resource "aws_efs_mount_target" "home" {
  for_each        = { for i, id in var.subnet_ids : tostring(i) => id }
  file_system_id  = aws_efs_file_system.home.id
  subnet_id       = each.value
  security_groups = [aws_security_group.efs.id]
}

resource "aws_route53_record" "cell_zot" {
  for_each = var.cells
  zone_id  = local.zone_id
  name     = "zot.${each.key}.${var.dns_zone_name}"
  type     = "A"
  ttl      = 300
  records  = [each.value.zot_ip]
}

# Each cell's environments (AFK-814), `<env>-<product>.<cell>.<zone>`, at the
# load balancer of the cell's own `environments` Gateway. Zot's record is more
# specific, so it still names Zot.
resource "aws_route53_record" "cell_environments" {
  for_each = { for name, c in var.cells : name => c if c.env_host != null }
  zone_id  = local.zone_id
  name     = "*.${each.key}.${var.dns_zone_name}"
  type     = "CNAME"
  ttl      = 300
  records  = [each.value.env_host]
}

# The door's own hostnames, at its load balancer, and Zot's at its ClusterIP,
# as hub-door does on AKS.
resource "aws_route53_record" "door" {
  for_each = var.door == null ? toset([]) : toset(var.door.hostnames)
  zone_id  = local.zone_id
  name     = each.value
  type     = "CNAME"
  ttl      = 300
  records  = [var.door.host]
}

resource "aws_route53_record" "zot" {
  count   = try(var.door.zot, null) == null ? 0 : 1
  zone_id = local.zone_id
  name    = var.door.zot.hostname
  type    = "A"
  ttl     = 300
  records = [var.door.zot.ip]
}

# The zone was one resource before hosted_zone_id could name the bootstrap's.
moved {
  from = aws_route53_zone.this
  to   = aws_route53_zone.this[0]
}

# Step ① (AFK-2148): the door behind PrivateLink. The chart's door.internal
# makes its NLB internal; this fronts it with an endpoint service that only
# the cells' accounts may connect to, with no acceptance step, so each cell
# root's interface endpoint reaches the door from its own VPC. The NLB is the
# Load Balancer Controller's, found by the name door.host begins with, after
# the `internal-` an internal NLB's hostname carries. AWS
# won't delete an NLB an endpoint service fronts, so a take-down sets door
# null here, after every cell's endpoint has gone, before the chart's.
data "aws_lb" "door" {
  count = local.privatelink ? 1 : 0
  name  = regex("^(?:internal-)?(.+)-[0-9a-f]+\\.elb\\.", var.door.host)[0]
}

locals {
  privatelink = var.door != null && length(var.door_principals) > 0
}

resource "aws_vpc_endpoint_service" "door" {
  count                      = local.privatelink ? 1 : 0
  network_load_balancer_arns = [data.aws_lb.door[0].arn]
  acceptance_required        = false
  allowed_principals         = var.door_principals
  tags                       = merge(var.tags, { Name = "${var.cluster_name}-door" })
}

# Bedrock through the hub's own VPC, for Check (step ①): Check calls Bedrock
# from the hub for every account, so the hub needs its own private path too.
module "bedrock" {
  source = "../aws-bedrock-endpoint"
  count  = var.bedrock_endpoint == null ? 0 : 1

  name                     = var.cluster_name
  vpc_id                   = var.vpc_id
  subnet_ids               = var.bedrock_endpoint.subnet_ids
  client_security_group_id = module.cluster.cluster_security_group_id
  principal_arns           = var.bedrock_endpoint.principal_arns
  models                   = var.bedrock_endpoint.models
  tags                     = var.tags
}

# A host with no way in, for people to reach an internal door from their own
# machine by SSM port forwarding, where the installation has no network of
# its own into the VPC (the AWS rehearsal). Its instance profile is the
# bootstrap's (aws-bootstrap's bastion), and its only rule lets it out on 443:
# to SSM, through NAT, and to the door.
data "aws_ssm_parameter" "bastion_ami" {
  count = var.bastion == null ? 0 : 1
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_security_group" "bastion" {
  count       = var.bastion == null ? 0 : 1
  name_prefix = "${var.cluster_name}-bastion-"
  description = "No way in, HTTPS out: SSM and the door"
  vpc_id      = var.vpc_id
  tags        = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_egress_rule" "bastion" {
  count             = var.bastion == null ? 0 : 1
  security_group_id = aws_security_group.bastion[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_instance" "bastion" {
  count                  = var.bastion == null ? 0 : 1
  ami                    = data.aws_ssm_parameter.bastion_ami[0].insecure_value
  instance_type          = "t4g.nano"
  subnet_id              = var.bastion.subnet_id
  iam_instance_profile   = var.bastion.instance_profile
  vpc_security_group_ids = [aws_security_group.bastion[0].id]

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    encrypted  = true
    kms_key_id = var.disks_key_arn
  }

  tags = merge(var.tags, { Name = "${var.cluster_name}-bastion" })

  lifecycle {
    ignore_changes = [ami]
  }
}
