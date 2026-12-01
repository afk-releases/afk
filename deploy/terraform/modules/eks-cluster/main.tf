# An EKS cluster as afk runs one, shared by eks-hub and eks-cell (AFK-2144):
# the cluster with its Secrets under KMS, its node groups, its add-ons and
# who reaches its API, in access.tf. It makes no IAM and no network: every
# role is aws-bootstrap's, passed in, and the subnets are the installation's.

# The control plane's log group, made here before the cluster so it carries
# a retention and goes with a destroy: EKS would otherwise make it itself,
# outside Terraform, and keep it forever (AFK-2146).
resource "aws_cloudwatch_log_group" "control_plane" {
  count             = length(var.log_types) > 0 ? 1 : 0
  name              = "/aws/eks/${var.cluster_name}/cluster"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_eks_cluster" "this" {
  name     = var.cluster_name
  version  = var.kubernetes_version
  role_arn = var.roles.cluster

  # Every add-on is managed below, so none is installed unmanaged first.
  bootstrap_self_managed_addons = false

  access_config {
    authentication_mode                         = "API"
    bootstrap_cluster_creator_admin_permissions = false
  }

  vpc_config {
    subnet_ids              = var.subnet_ids
    endpoint_private_access = true
    endpoint_public_access  = length(var.endpoint_public_access_cidrs) > 0
    public_access_cidrs     = length(var.endpoint_public_access_cidrs) > 0 ? var.endpoint_public_access_cidrs : null
  }

  encryption_config {
    resources = ["secrets"]
    provider {
      key_arn = var.secrets_key_arn
    }
  }

  # Standard support only: extended support bills the control plane six times over.
  upgrade_policy {
    support_type = "STANDARD"
  }

  enabled_cluster_log_types = var.log_types

  tags = var.tags

  depends_on = [aws_cloudwatch_log_group.control_plane]
}

# A cell's node fence (AFK-5552), as user data in the MIME form a managed
# node group merges with its own: see node-fence/user-data.sh.
locals {
  node_fence = !var.node_fence ? null : base64encode(join("\r\n", [
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=\"//\"",
    "",
    "--//",
    "Content-Type: text/x-shellscript; charset=\"us-ascii\"",
    "",
    templatefile("${path.module}/node-fence/user-data.sh", { rules = file("${path.module}/node-fence/node-fence.nft") }),
    "--//--",
    "",
  ]))
}

# Each pool's launch template: its root volume encrypted under the disks key,
# instance metadata reachable from the node alone (one hop, tokens required),
# so a pod never reads the node role's credentials, and, where node_fence is
# on, the node fence.
resource "aws_launch_template" "pool" {
  for_each    = var.pools
  name_prefix = "${var.cluster_name}-${each.key}-"
  user_data   = local.node_fence

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = each.value.disk_size_gb
      volume_type           = "gp3"
      encrypted             = true
      kms_key_id            = var.secrets_key_arn
      delete_on_termination = true
    }
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = "${var.cluster_name}-${each.key}" })
  }

  tags = var.tags
}

locals {
  always_on = { for k, p in var.pools : k => p if !p.burst }
  burst     = { for k, p in var.pools : k => p if p.burst }
}

# The always-on pools: their count is the user's card (AFK-1961).
resource "aws_eks_node_group" "always_on" {
  for_each        = local.always_on
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "${var.cluster_name}-${each.key}"
  node_role_arn   = var.roles.node
  subnet_ids      = coalesce(each.value.subnet_ids, var.subnet_ids)
  instance_types  = each.value.instance_types
  ami_type        = each.value.ami_type
  capacity_type   = "ON_DEMAND"
  labels          = merge(each.value.labels, { "afk.dev-squad.com/pool" = each.key })

  scaling_config {
    min_size     = each.value.min_nodes
    desired_size = each.value.min_nodes
    max_size     = each.value.max_nodes
  }

  launch_template {
    id      = aws_launch_template.pool[each.key].id
    version = aws_launch_template.pool[each.key].latest_version
  }

  dynamic "taint" {
    for_each = each.value.taints
    content {
      key    = taint.value.key
      value  = taint.value.value
      effect = taint.value.effect
    }
  }

  update_config {
    max_unavailable = 1
  }

  tags = var.tags

  # Cluster Autoscaler moves the desired count between the bounds.
  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  depends_on = [aws_eks_addon.networking]
}

# The burst pools, from zero: Cluster Autoscaler (cluster-base) finds them by
# the k8s.io/cluster-autoscaler tags EKS puts on their groups, and reads their
# labels and taints from EKS while they are at zero. Only their maximum moves
# without the user's card (AFK-1961), at this one address.
resource "aws_eks_node_group" "burst" {
  for_each        = local.burst
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "${var.cluster_name}-${each.key}"
  node_role_arn   = var.roles.node
  subnet_ids      = coalesce(each.value.subnet_ids, var.subnet_ids)
  instance_types  = each.value.instance_types
  ami_type        = each.value.ami_type
  capacity_type   = "ON_DEMAND"
  labels          = merge(each.value.labels, { "afk.dev-squad.com/pool" = each.key })

  scaling_config {
    min_size     = 0
    desired_size = 0
    max_size     = each.value.max_nodes
  }

  launch_template {
    id      = aws_launch_template.pool[each.key].id
    version = aws_launch_template.pool[each.key].latest_version
  }

  dynamic "taint" {
    for_each = each.value.taints
    content {
      key    = taint.value.key
      value  = taint.value.value
      effect = taint.value.effect
    }
  }

  update_config {
    max_unavailable = 1
  }

  tags = var.tags

  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  depends_on = [aws_eks_addon.networking]
}

# What a node needs before it is Ready: the VPC CNI (with network policy, which
# the cells' fences rely on), kube-proxy, and the Pod Identity agent the rest
# take their roles through.
locals {
  networking = {
    "vpc-cni" = {
      configuration = jsonencode({ enableNetworkPolicy = "true" })
      identity      = { service_account = "aws-node", role_arn = var.roles.vpc_cni }
    }
    "kube-proxy"             = { configuration = null, identity = null }
    "eks-pod-identity-agent" = { configuration = null, identity = null }
  }
  workloads = merge(
    {
      "coredns"            = { identity = null }
      "aws-ebs-csi-driver" = { identity = { service_account = "ebs-csi-controller-sa", role_arn = var.roles.ebs_csi } }
    },
    var.roles.efs_csi == null ? {} : {
      "aws-efs-csi-driver" = { identity = { service_account = "efs-csi-controller-sa", role_arn = var.roles.efs_csi } }
    },
  )
}

resource "aws_eks_addon" "networking" {
  for_each                    = local.networking
  cluster_name                = aws_eks_cluster.this.name
  addon_name                  = each.key
  configuration_values        = each.value.configuration
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"

  dynamic "pod_identity_association" {
    for_each = each.value.identity == null ? [] : [each.value.identity]
    content {
      service_account = pod_identity_association.value.service_account
      role_arn        = pod_identity_association.value.role_arn
    }
  }

  tags = var.tags
}

# The add-ons whose pods need a node to run on.
resource "aws_eks_addon" "workloads" {
  for_each                    = local.workloads
  cluster_name                = aws_eks_cluster.this.name
  addon_name                  = each.key
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"

  dynamic "pod_identity_association" {
    for_each = each.value.identity == null ? [] : [each.value.identity]
    content {
      service_account = pod_identity_association.value.service_account
      role_arn        = pod_identity_association.value.role_arn
    }
  }

  tags = var.tags

  depends_on = [aws_eks_node_group.always_on]
}

# The cluster's own controllers that cluster-base installs by Helm, and afk's
# parts: each a role from aws-bootstrap, for one service account.
locals {
  pod_identities = merge(
    {
      load_balancer      = { namespace = "kube-system", service_account = "aws-load-balancer-controller", role_arn = var.roles.load_balancer }
      cluster_autoscaler = { namespace = "kube-system", service_account = "cluster-autoscaler", role_arn = var.roles.cluster_autoscaler }
    },
    var.pod_identities,
  )
}

resource "aws_eks_pod_identity_association" "this" {
  for_each        = local.pod_identities
  cluster_name    = aws_eks_cluster.this.name
  namespace       = each.value.namespace
  service_account = each.value.service_account
  role_arn        = each.value.role_arn
  tags            = var.tags

  depends_on = [aws_eks_addon.networking]
}
