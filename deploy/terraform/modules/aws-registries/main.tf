# Step ② (AFK-2149): the registries an installation reads packages and
# images from inside its own account, so no session, check, build or node
# needs a public registry. Called by each account's bootstrap root beside
# aws-bootstrap, since what it holds outlives every rebuild of the cluster,
# as the zone and the backup bucket do, and ECR makes the cached
# repositories itself on first pull, outside Terraform: a root's destroy
# would leave them.
#
# - ECR's pull-through cache: a rule and a creation template per upstream.
#   Nodes pull `<registry>/<prefix>/<path>` (cluster-base, the cell base and
#   both charts name images so), and a cell's Zot mirrors each upstream
#   through it. Who may pull, and make a cached repository on its first pull,
#   is aws-bootstrap's (`ecr_pull_through`, its node role and `ecr_pull`
#   workloads).
# - CodeArtifact, where `codeartifact` is set: one domain, with `npm` on
#   npmjs.com and `pypi` on PyPI. A cell's agent trades a token for it
#   (aws-bootstrap's `codeartifact` workloads), and its gateway puts that
#   token in for sessions, checks and builds, which never hold it.
#
# Nothing here makes IAM: ECR reads an upstream's secret through its own
# service-linked role, which it makes with the first rule.

data "aws_caller_identity" "this" {}
data "aws_region" "this" {}

locals {
  registry = "${data.aws_caller_identity.this.account_id}.dkr.ecr.${data.aws_region.this.region}.amazonaws.com"
  secrets  = { for k, u in var.upstreams : k => u if u.credential }
}

# What a person puts once: `{"username": …, "accessToken": …}` for the
# upstream's read-only token. ECR takes only a secret under
# ecr-pullthroughcache/ in its own account, encrypted with Secrets Manager's
# own key (no customer key), so this is the one secret not under the
# bootstrap's secrets key. Terraform never holds a value.
resource "aws_secretsmanager_secret" "upstream" {
  for_each                = local.secrets
  name                    = "ecr-pullthroughcache/${var.name}-${each.value.prefix}"
  description             = "ECR's read-only token for ${each.key}, put by a person"
  recovery_window_in_days = 7
  tags                    = var.tags
}

resource "aws_ecr_pull_through_cache_rule" "this" {
  for_each              = var.upstreams
  ecr_repository_prefix = each.value.prefix
  upstream_registry_url = each.value.upstream
  credential_arn        = each.value.credential ? aws_secretsmanager_secret.upstream[each.key].arn : null
}

# How ECR makes each cached repository: tags mutable, so a cached tag
# follows its upstream, and images expired a while after they were cached.
# No resource tags: ECR applies a template's tags only through a repository
# creation role (customRoleArn), and without one it makes no repository, so
# every first pull through the cache answers "not found" (AFK-2149).
resource "aws_ecr_repository_creation_template" "this" {
  for_each             = var.upstreams
  prefix               = each.value.prefix
  description          = "Cached from ${each.key} (AFK-2149)"
  applied_for          = ["PULL_THROUGH_CACHE"]
  image_tag_mutability = "MUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }

  lifecycle_policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire what was cached ${var.cache_days} days ago"
      selection    = { tagStatus = "any", countType = "sinceImagePushed", countUnit = "days", countNumber = var.cache_days }
      action       = { type = "expire" }
    }]
  })
}

resource "aws_codeartifact_domain" "this" {
  count  = var.codeartifact ? 1 : 0
  domain = var.name
  tags   = var.tags
}

resource "aws_codeartifact_repository" "this" {
  for_each = var.codeartifact ? { npm = "public:npmjs", pypi = "public:pypi" } : {}

  repository  = each.key
  domain      = aws_codeartifact_domain.this[0].domain
  description = "Packages from ${each.value}, cached (AFK-2149)"
  tags        = var.tags

  external_connections {
    external_connection_name = each.value
  }
}
