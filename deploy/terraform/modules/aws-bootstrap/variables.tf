variable "name" {
  description = "Prefixes everything here: the roles (under the IAM path /afk/<name>/), the keys' aliases and the budget."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.name))
    error_message = "A short lower-case name: it prefixes role names, which IAM caps at 64 characters."
  }
}

variable "cluster_name" {
  description = "The EKS cluster this account's Terraform root makes (eks-hub's or eks-cell's cluster_name). Every Pod Identity trust here names it."
  type        = string
}

variable "cluster_oidc_issuer_url" {
  description = "That cluster's OIDC issuer, from its root's oidc_issuer_url output once the cluster exists. Empty until then: the IRSA roles, and the cluster's IAM OIDC provider, wait for it, and the bootstrap is applied again."
  type        = string
  default     = ""
}

variable "terraform" {
  description = <<-EOT
    The role this account's Terraform job assumes by web identity, from the
    delivering cluster: its issuer, and the one service account
    (`system:serviceaccount:<namespace>:<name>`) its token must name. It may
    read and write state under `state_prefixes` alone, build EKS, EC2, EFS and
    Route 53, and pass only this bootstrap's roles; it creates and changes no
    IAM. `assumable_role_arns` are roles in other accounts it may assume: a
    cell's, the hub account's records role.
  EOT
  type = object({
    issuer_url          = string
    subject             = string
    state_prefixes      = list(string)
    assumable_role_arns = optional(list(string), [])
  })

  validation {
    condition     = startswith(var.terraform.issuer_url, "https://") && can(regex("^system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$", var.terraform.subject))
    error_message = "The issuer is an https URL, and the subject one service account, system:serviceaccount:<namespace>:<name>, with no wildcard."
  }
  validation {
    condition     = length(var.terraform.state_prefixes) > 0 && alltrue([for p in var.terraform.state_prefixes : endswith(p, "/") && !startswith(p, "bootstrap")])
    error_message = "State prefixes end in /, and none reaches bootstrap/, which is the bootstrap's own."
  }
}

variable "state_bucket_name" {
  description = "Terraform state, versioned and under the state key: the job's roots under their prefixes, and the bootstrap's own under bootstrap/, which the job can't reach."
  type        = string
}

variable "backup_bucket" {
  description = "The backups' bucket, versioned, under the backups key, with Object Lock holding each version for `retention_days`. Null for none: a cell's account keeps no backups."
  type = object({
    name           = string
    retention_days = optional(number, 30)
    lock_mode      = optional(string, "GOVERNANCE")
  })
  default = null

  validation {
    condition     = var.backup_bucket == null || contains(["GOVERNANCE", "COMPLIANCE"], try(var.backup_bucket.lock_mode, ""))
    error_message = "Object Lock's mode is GOVERNANCE or COMPLIANCE."
  }
}

variable "seal_key" {
  description = "Whether to make OpenBao's seal key: the hub's account does, a cell's doesn't."
  type        = bool
  default     = false
}

variable "efs" {
  description = "Whether the cluster mounts EFS, so needs the EFS CSI driver's role: the hub's does."
  type        = bool
  default     = false
}

variable "dns_zone_name" {
  description = "The zone cert-manager answers DNS-01 in. Its role may change only TXT records named _acme-challenge under it."
  type        = string
  default     = null
}

variable "hosted_zone" {
  description = "Whether to make dns_zone_name's Route 53 zone here, so it outlives the cluster and its delegation is set once: eks-hub then takes its id (hosted_zone_id) rather than making one. The Terraform job may then change records in this zone alone, and make no zone."
  type        = bool
  default     = false
}

variable "workloads" {
  description = <<-EOT
    The roles afk's own parts run as, keyed by a short name, each for one
    namespace and service account (the chart's), by Pod Identity unless its
    part documents only IRSA (`identity = "irsa"`). What each may do:
    `seal` uses the seal key; `backup_prefix` writes and prunes backups under
    that prefix of the backup bucket; `backup_read_prefix` only reads one;
    `backup_head` may also head the bucket and list its keys with no
    prefix, as Barman Cloud does before it archives or restores (AFK-2146);
    `dns` answers cert-manager's DNS-01 challenges; `secrets` reads those of
    the bootstrap's `secrets`, by key; `ecr_pull` pulls through
    `ecr_pull_through`'s prefixes, as a cell's Zot mirrors them (AFK-2149);
    `codeartifact` trades a token for the CodeArtifact domain aws-registries
    makes under `name`, which reads its repositories alone, as a cell's agent
    does for its gateway.
  EOT
  type = map(object({
    namespace          = string
    service_account    = string
    identity           = optional(string, "pod_identity")
    seal               = optional(bool, false)
    backup_prefix      = optional(string)
    backup_read_prefix = optional(string)
    backup_head        = optional(bool, false)
    dns                = optional(bool, false)
    secrets            = optional(list(string), [])
    ecr_pull           = optional(bool, false)
    codeartifact       = optional(bool, false)
  }))
  default = {}

  validation {
    condition     = alltrue([for w in var.workloads : contains(["pod_identity", "irsa"], w.identity)])
    error_message = "A workload's identity is pod_identity or irsa."
  }
  validation {
    condition     = alltrue([for w in var.workloads : can(regex("^[a-z0-9-]+$", w.namespace)) && can(regex("^[a-z0-9-]+$", w.service_account))])
    error_message = "A workload names one namespace and one service account, with no wildcard."
  }
}

variable "ecr_pull_through" {
  description = "Step ② (AFK-2149): the repository prefixes of the pull-through cache aws-registries makes in this account (its `prefixes` output's values). The nodes, and each `ecr_pull` workload, may then make a cached repository under one on its first pull, which AmazonEC2ContainerRegistryPullOnly doesn't grant. Empty: none."
  type        = list(string)
  default     = []
}

variable "secrets" {
  description = "Secrets Manager secrets made here, empty, by key: what a person puts once (an Anthropic key, a GitHub App's key) so that a rebuilt cluster takes it back with no person. Each is under the secrets key, and only a workload whose `secrets` names it may read it. Terraform never holds a value: a person puts it with `aws secretsmanager put-secret-value`."
  type = map(object({
    description = string
  }))
  default = {}

  validation {
    condition     = alltrue([for k in keys(var.secrets) : can(regex("^[a-z0-9-]+$", k))])
    error_message = "A secret's key is lower-case letters, digits and dashes: it names the secret <name>/<key>."
  }
}

variable "cluster_access" {
  description = <<-EOT
    Roles that reach this account's cluster's API, by key: each may only
    DescribeCluster on var.cluster_name, and the root gives it an EKS access
    entry. Each trusts only the IAM users or roles `principal_arns` names, in
    any account, by aws:PrincipalArn, so the role can be made before they are.
    A helm delivery's deliverer and sessions' operator, say.
  EOT
  type = map(object({
    principal_arns = list(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for a in var.cluster_access : length(a.principal_arns) > 0 && alltrue([for p in a.principal_arns : can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:(user|role)/.+$", p))])])
    error_message = "Each role trusts named IAM users or roles: arn:aws:iam::<account>:user/... or :role/..., never an account or a wildcard."
  }
}

variable "cluster_users" {
  description = "IAM users, by key, whose access key a person mints and puts where afk reads it (a delivery secret, a product credential): each may only assume the roles `role_arns` names (cluster_access roles, here or in another account), and is denied everything after `expires` (RFC 3339), which goes in the expiry register. No key is made here."
  type = map(object({
    role_arns = list(string)
    expires   = string
  }))
  default = {}

  validation {
    condition     = alltrue([for u in var.cluster_users : can(formatdate("YYYY", u.expires)) && length(u.role_arns) > 0])
    error_message = "A cluster user names the roles it may assume, and expires at an RFC 3339 time."
  }
}

variable "bedrock_web_identity" {
  description = "A keyless Bedrock account's role (AFK-1073): trusted by web identity from afk's own issuer, for the one account's subject (`account:<id>`), with audience sts.amazonaws.com; it may only invoke Anthropic's models and read inference profiles, and is denied everything after `expires`. `thumbprints` are the issuer's CA's SHA-1 thumbprints: given, IAM makes the issuer's provider without reaching it, which a board's issuer needs where the board isn't up at bootstrap. For a publicly trusted certificate IAM checks against its own CA library and ignores them. Null for none."
  type = object({
    issuer_url  = string
    subject     = string
    expires     = string
    thumbprints = optional(list(string))
  })
  default = null

  validation {
    condition     = var.bedrock_web_identity == null || (startswith(try(var.bedrock_web_identity.issuer_url, ""), "https://") && can(regex("^account:[0-9a-f-]+$", try(var.bedrock_web_identity.subject, ""))) && can(formatdate("YYYY", try(var.bedrock_web_identity.expires, ""))))
    error_message = "An https issuer, one account's subject (account:<id>), and an RFC 3339 expiry."
  }
}

variable "record_writers" {
  description = "Roles another account's Terraform job assumes to write records in this account's zone: each pinned to that job's role ARN by aws:PrincipalArn, so either account may be bootstrapped first, and to records named under one of its `suffixes` (`<cell>.<zone>`, say). With hosted_zone, zone_id may be left empty for this bootstrap's own zone."
  type = map(object({
    principal_arn = string
    zone_id       = optional(string, "")
    suffixes      = list(string)
  }))
  default = {}
}

variable "bedrock_invoker" {
  description = "An IAM user whose access key the cell's gateway signs Bedrock calls with (AFK-1078's route, until the gateway's own role): it may only invoke Anthropic's models and read inference profiles, and is denied everything after `expires` (RFC 3339). No key is made here; a person mints one and puts it in OpenBao. Null for none."
  type = object({
    expires = string
  })
  default = null

  validation {
    condition     = var.bedrock_invoker == null || can(formatdate("YYYY", try(var.bedrock_invoker.expires, "")))
    error_message = "expires is an RFC 3339 time, 2027-01-31T00:00:00Z say."
  }
}

variable "bedrock_source_vpces" {
  description = "Step ① (AFK-2148): the Bedrock runtime endpoints (eks-hub's and eks-cell's bedrock_endpoint_id) that alone may carry the keyless role's and the invoke-only user's model calls: a deny on their invoke actions anywhere else, by aws:SourceVpce. Set after the roots have made the endpoints, and changed by a re-apply whenever one is remade. Empty: no such deny."
  type        = list(string)
  default     = []
}

variable "bastion" {
  description = "Step ① (AFK-2148): a role and instance profile for eks-hub's bastion, which may only be an SSM managed instance, where people reach an internal door by SSM port forwarding rather than their own network."
  type        = bool
  default     = false
}

variable "service_linked_roles" {
  description = "The service-linked roles to make, since the Terraform job can't: those EKS, its node groups, Auto Scaling and Elastic Load Balancing use. Leave out any the account already has."
  type        = set(string)
  default     = ["eks.amazonaws.com", "eks-nodegroup.amazonaws.com", "autoscaling.amazonaws.com", "elasticloadbalancing.amazonaws.com"]
}

variable "budget" {
  description = "The account's monthly spend ceiling, alerting the emails at each threshold (percent of the amount, actual), and at 100% forecast."
  type = object({
    amount     = number
    currency   = optional(string, "USD")
    emails     = list(string)
    thresholds = optional(list(number), [50, 80, 100])
  })
}

variable "tags" {
  type    = map(string)
  default = {}
}
