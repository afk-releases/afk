# Step ② (AFK-2149): each upstream cached under its own prefix, with a
# secret only where ECR requires one, and CodeArtifact only where asked.
# Nothing is planned against AWS: the provider is mocked.

mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444455556666" }
  }
  mock_resource "aws_codeartifact_domain" {
    defaults = { s3_bucket_arn = "arn:aws:s3:::assets-111122223333-eu-west-2" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-2:444455556666:secret:ecr-pullthroughcache/test-AbCdEf" }
  }
}

variables {
  name = "afk-test-cell"
  tags = { afk = "test" }
}

run "caches_each_upstream" {
  command = apply

  assert {
    condition = {
      for k, r in aws_ecr_pull_through_cache_rule.this : k => [r.ecr_repository_prefix, r.upstream_registry_url]
      } == {
      "docker.io"       = ["docker-hub", "registry-1.docker.io"]
      "ghcr.io"         = ["github", "ghcr.io"]
      "quay.io"         = ["quay", "quay.io"]
      "registry.k8s.io" = ["kubernetes", "registry.k8s.io"]
      "public.ecr.aws"  = ["ecr-public", "public.ecr.aws"]
    }
    error_message = "Every upstream a cell's Zot mirrors, but MCR, is cached under its prefix."
  }
  assert {
    condition     = keys(aws_secretsmanager_secret.upstream) == ["docker.io", "ghcr.io"] && aws_secretsmanager_secret.upstream["docker.io"].name == "ecr-pullthroughcache/afk-test-cell-docker-hub" && aws_secretsmanager_secret.upstream["docker.io"].kms_key_id == null
    error_message = "Only Docker Hub and ghcr.io take a credential, each under ecr-pullthroughcache/ and Secrets Manager's own key, as ECR requires."
  }
  assert {
    condition     = aws_ecr_pull_through_cache_rule.this["quay.io"].credential_arn == null && aws_ecr_pull_through_cache_rule.this["docker.io"].credential_arn == aws_secretsmanager_secret.upstream["docker.io"].arn
    error_message = "A rule names its upstream's secret where it has one, and none otherwise."
  }
  assert {
    condition     = alltrue([for k, t in aws_ecr_repository_creation_template.this : t.prefix == var.upstreams[k].prefix && t.applied_for == toset(["PULL_THROUGH_CACHE"]) && t.image_tag_mutability == "MUTABLE"])
    error_message = "Each prefix's cached repositories are made with mutable tags, so a cached tag follows its upstream."
  }
  assert {
    condition     = alltrue([for t in aws_ecr_repository_creation_template.this : length(coalesce(t.resource_tags, {})) == 0 && t.custom_role_arn == null])
    error_message = "No template names resource tags, which ECR applies only through a creation role the module doesn't make, failing every first pull."
  }
  assert {
    condition     = length(aws_codeartifact_domain.this) == 0 && output.codeartifact == null
    error_message = "No CodeArtifact unless asked: the hub account installs no packages."
  }
  assert {
    condition     = output.mirrors["docker.io"] == { url = "https://444455556666.dkr.ecr.eu-west-2.amazonaws.com", prefix = "docker-hub", credentialHelper = "ecr" }
    error_message = "A cell's Zot mirrors Docker Hub through this account's cache, signing in with ECR's helper."
  }
}

run "codeartifact_in_the_cell" {
  command = apply

  variables {
    codeartifact = true
  }

  assert {
    condition = {
      for k, r in aws_codeartifact_repository.this : k => one(r.external_connections).external_connection_name
    } == { npm = "public:npmjs", pypi = "public:pypi" }
    error_message = "npm reads npmjs.com and pypi reads PyPI, each through its own repository."
  }
  assert {
    condition     = output.codeartifact == { domain = "afk-test-cell", owner = "444455556666", region = "eu-west-2", npm = "npm", pypi = "pypi", assets = "assets-111122223333-eu-west-2" }
    error_message = "The domain's coordinates, and the bucket npm's tarballs come from, are what a cell's values name."
  }
}
