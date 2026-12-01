variable "name" {
  description = "The installation's name in this account, as aws-bootstrap's `name`: it prefixes the upstream secrets and names the CodeArtifact domain."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,48}[a-z0-9]$", var.name))
    error_message = "name is lower-case letters, digits and dashes, as a CodeArtifact domain's name must be."
  }
}

variable "upstreams" {
  description = <<-EOT
    The public registries ECR caches, by the name a cell's Zot mirrors each
    under (mirror/<registry>/), each with the repository prefix its cached
    repositories take here and the registry ECR pulls from. `credential`
    makes the registry's secret, `ecr-pullthroughcache/<name>-<prefix>`,
    empty: ECR refuses a Docker Hub or ghcr.io rule without one, and a
    person puts its value once.
  EOT
  type = map(object({
    prefix     = string
    upstream   = string
    credential = optional(bool, false)
  }))
  default = {
    "docker.io"       = { prefix = "docker-hub", upstream = "registry-1.docker.io", credential = true }
    "ghcr.io"         = { prefix = "github", upstream = "ghcr.io", credential = true }
    "quay.io"         = { prefix = "quay", upstream = "quay.io" }
    "registry.k8s.io" = { prefix = "kubernetes", upstream = "registry.k8s.io" }
    "public.ecr.aws"  = { prefix = "ecr-public", upstream = "public.ecr.aws" }
  }

  validation {
    condition     = alltrue([for u in var.upstreams : can(regex("^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$", u.prefix))])
    error_message = "A repository prefix is 3 to 30 lower-case letters, digits and dashes, as ECR's rules take."
  }
}

variable "cache_days" {
  description = "How long a cached image stays after it was pulled into the cache, before ECR's lifecycle expires it; pulled again, it comes back from upstream."
  type        = number
  default     = 90
}

variable "codeartifact" {
  description = "Whether to make the CodeArtifact domain, with an `npm` repository on npmjs.com and a `pypi` repository on PyPI: the cell account's, where sessions, checks and builds install packages."
  type        = bool
  default     = false
}

variable "tags" {
  type    = map(string)
  default = {}
}
