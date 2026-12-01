output "cluster_name" {
  value = aws_eks_cluster.this.name
}

output "cluster_arn" {
  value = aws_eks_cluster.this.arn
}

output "endpoint" {
  value = aws_eks_cluster.this.endpoint
}

output "certificate_authority" {
  value = aws_eks_cluster.this.certificate_authority[0].data
}

output "oidc_issuer_url" {
  description = "The cluster's issuer: aws-bootstrap's cluster_oidc_issuer_url, for the parts that take their role by IRSA."
  value       = aws_eks_cluster.this.identity[0].oidc[0].issuer
}

output "cluster_security_group_id" {
  description = "The security group EKS puts on the control plane and every managed node."
  value       = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
}

output "node_groups" {
  description = "Each pool's node group name."
  value       = merge({ for k, g in aws_eks_node_group.always_on : k => g.node_group_name }, { for k, g in aws_eks_node_group.burst : k => g.node_group_name })
}

output "node_group_subnets" {
  description = "Each pool's subnets: the cluster's, unless the pool names its own."
  value       = merge({ for k, g in aws_eks_node_group.always_on : k => g.subnet_ids }, { for k, g in aws_eks_node_group.burst : k => g.subnet_ids })
}

output "cluster_subnets" {
  description = "The subnets the control plane's interfaces span."
  value       = aws_eks_cluster.this.vpc_config[0].subnet_ids
}
