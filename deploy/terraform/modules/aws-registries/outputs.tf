output "registry" {
  description = "This account's ECR registry host, which images through the cache are named under: `<registry>/<prefix>/<path>`."
  value       = local.registry
}

output "prefixes" {
  description = "Each upstream's repository prefix here, by the registry a cell's Zot mirrors: aws-bootstrap's `ecr_pull_through`, and hub.env's or cell.env's AFK_IMAGE_MIRROR."
  value       = { for k, u in var.upstreams : k => u.prefix }
}

output "mirrors" {
  description = "A cell's `zot.mirrors`: each upstream through the cache, with ECR's credential helper."
  value       = { for k, u in var.upstreams : k => { url = "https://${local.registry}", prefix = u.prefix, credentialHelper = "ecr" } }
}

output "upstream_secrets" {
  description = "The secrets a person puts each upstream's token in, by registry."
  value       = { for k, s in aws_secretsmanager_secret.upstream : k => s.name }
}

output "codeartifact" {
  description = "A cell's `registries.codeartifact`, where `codeartifact` is set, with `assets` the bucket CodeArtifact keeps the domain's packages in; null otherwise."
  value = var.codeartifact ? {
    domain = aws_codeartifact_domain.this[0].domain
    owner  = data.aws_caller_identity.this.account_id
    region = data.aws_region.this.region
    npm    = aws_codeartifact_repository.this["npm"].repository
    pypi   = aws_codeartifact_repository.this["pypi"].repository
    assets = split(":", aws_codeartifact_domain.this[0].s3_bucket_arn)[5]
  } : null
}
