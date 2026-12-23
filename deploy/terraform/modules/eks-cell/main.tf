# A cell in an EKS cluster of its own (AFK-2144), usually in an account of its
# own: the cluster (eks-cluster) with an always-on pool, the cell's own pool
# and any burst pools, and the cell's records in the hub's zone through
# aws.zone. It takes the cell account's provider, subnets and every role from
# that account's aws-bootstrap: it makes no VPC or subnet and no IAM. The
# cluster spans every subnet, and every pool's nodes go in node_subnet_id's
# zone alone. Step ① (AFK-2148) adds the door's interface endpoint, its
# private zones, and a Bedrock endpoint.

locals {
  pools = merge(
    {
      system = {
        instance_types = var.always_on.instance_types
        min_nodes      = var.always_on.nodes
        max_nodes      = var.always_on.nodes
        ami_type       = var.always_on.ami_type
        disk_size_gb   = var.always_on.disk_size_gb
        subnet_ids     = [var.node_subnet_id]
      }
      "cell${var.name}" = {
        instance_types = var.cell_pool.instance_types
        max_nodes      = var.cell_pool.max_nodes
        burst          = true
        ami_type       = var.cell_pool.ami_type
        disk_size_gb   = var.cell_pool.disk_size_gb
        subnet_ids     = [var.node_subnet_id]
        labels         = { "afk.dev-squad.com/cell" = var.name }
        taints         = [{ key = "afk.dev-squad.com/cell", value = var.name }]
      }
    },
    { for k, p in var.burst : k => merge(p, { burst = true, subnet_ids = [var.node_subnet_id] }) },
  )
}

module "cluster" {
  source = "../eks-cluster"

  cluster_name                 = var.cluster_name
  kubernetes_version           = var.kubernetes_version
  subnet_ids                   = var.subnet_ids
  endpoint_public_access_cidrs = var.endpoint_public_access_cidrs
  roles                        = var.roles
  secrets_key_arn              = var.disks_key_arn
  pools                        = local.pools
  # Sessions run here: no pod reaches its own node (AFK-5552), nor, from its
  # first packet, metadata or any node's kubelet (AFK-14910).
  node_fence         = true
  access_entries     = var.access_entries
  pod_identities     = var.pod_identities
  log_retention_days = var.log_retention_days
  tags               = var.tags
}

resource "aws_route53_record" "zot" {
  provider = aws.zone
  zone_id  = var.zone.id
  name     = "zot.${var.name}.${var.zone.name}"
  type     = "A"
  ttl      = 300
  records  = [var.zot_ip]
}

# The cell's environments (AFK-814), `<env>-<product>.<cell>.<zone>`. Zot's
# record is more specific, so it still names Zot.
resource "aws_route53_record" "environments" {
  count    = var.env_host == null ? 0 : 1
  provider = aws.zone
  zone_id  = var.zone.id
  name     = "*.${var.name}.${var.zone.name}"
  type     = "CNAME"
  ttl      = 300
  records  = [var.env_host]
}

# Step ① (AFK-2148): the cell reaches its hub's door through PrivateLink, an
# interface endpoint to the endpoint service eks-hub fronts the door with, in
# the VPC's endpoints subnets. Each door hostname the agent dials (the cell
# values' hub.machines and hub.join) gets a private zone of its own in this
# VPC, answering with the endpoint, so the agent reaches the door at its
# usual names and nothing else of the hub's zone is shadowed.
resource "aws_security_group" "door" {
  count       = var.door_endpoint == null ? 0 : 1
  name_prefix = "${var.cluster_name}-door-"
  description = "HTTPS to the hub door endpoint, from the cluster only"
  vpc_id      = var.vpc_id
  tags        = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "door" {
  count                        = var.door_endpoint == null ? 0 : 1
  security_group_id            = aws_security_group.door[0].id
  referenced_security_group_id = module.cluster.cluster_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_endpoint" "door" {
  count              = var.door_endpoint == null ? 0 : 1
  vpc_id             = var.vpc_id
  service_name       = var.door_endpoint.service_name
  vpc_endpoint_type  = "Interface"
  subnet_ids         = var.door_endpoint.subnet_ids
  security_group_ids = [aws_security_group.door[0].id]
  tags               = merge(var.tags, { Name = "${var.cluster_name}-door" })
}

resource "aws_route53_zone" "door" {
  for_each = var.door_endpoint == null ? toset([]) : toset(var.door_endpoint.hostnames)
  name     = each.value
  comment  = "The hub's door, through PrivateLink (AFK-2148)"
  tags     = var.tags

  vpc {
    vpc_id = var.vpc_id
  }
}

resource "aws_route53_record" "door" {
  for_each = aws_route53_zone.door
  zone_id  = each.value.zone_id
  name     = each.key
  type     = "A"

  alias {
    name                   = aws_vpc_endpoint.door[0].dns_entry[0].dns_name
    zone_id                = aws_vpc_endpoint.door[0].dns_entry[0].hosted_zone_id
    evaluate_target_health = false
  }
}

# Bedrock through the cell's own VPC (step ①), which the gateway's calls take
# by private DNS; the chart's network.endpointCidrs lets the gateway reach it.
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
