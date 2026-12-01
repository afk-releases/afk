# Every trust is pinned to one workload (AFK-2144): with every kind of role
# the module makes switched on, each role's trust is read as IAM will get it.
# A web-identity statement needs `<issuer>:aud` = sts.amazonaws.com and
# `<issuer>:sub` = one service account; a Pod Identity statement its cluster,
# namespace and service account; no principal is a wildcard. Otherwise any pod
# on the cluster could assume the role. The landing's `terraform` check fails
# any aws_iam_role outside this module's one `aws_iam_role.this`, so these
# assertions read every role afk's AWS modules make. Nothing is planned
# against AWS: the provider is mocked, and applied in memory.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111122223333" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
}

variables {
  name                    = "afk-test"
  cluster_name            = "afk-test"
  cluster_oidc_issuer_url = "https://oidc.eks.eu-west-2.amazonaws.com/id/EXAMPLE"
  terraform = {
    issuer_url          = "https://issuer.example.com"
    subject             = "system:serviceaccount:afk-terraform:terraform"
    state_prefixes      = ["hub/"]
    assumable_role_arns = ["arn:aws:iam::444455556666:role/afk/x/x-records-cell"]
  }
  state_bucket_name = "afk-test-tfstate"
  backup_bucket     = { name = "afk-test-backups" }
  seal_key          = true
  efs               = true
  dns_zone_name     = "afk.example.com"
  hosted_zone       = true
  secrets           = { anthropic = { description = "An Anthropic key" } }
  workloads = {
    openbao      = { namespace = "openbao", service_account = "openbao", seal = true, backup_prefix = "openbao/" }
    pg_backup    = { namespace = "afk", service_account = "afk-pg", identity = "irsa", backup_prefix = "pg/", backup_head = true }
    cert_manager = { namespace = "cert-manager", service_account = "cert-manager", dns = true }
    seed         = { namespace = "external-secrets", service_account = "external-secrets", secrets = ["anthropic"] }
  }
  record_writers = {
    cell = { principal_arn = "arn:aws:iam::444455556666:role/afk/cell/cell-terraform", suffixes = ["example.afk.example.com"] }
  }
  cluster_access = {
    deliverer = { principal_arns = ["arn:aws:iam::111122223333:user/afk/afk-test/afk-test-deliverer"] }
    operator  = { principal_arns = ["arn:aws:iam::111122223333:user/afk/afk-test/afk-test-operator", "arn:aws:iam::444455556666:user/other"] }
  }
  cluster_users = {
    deliverer = { role_arns = ["arn:aws:iam::111122223333:role/afk/afk-test/afk-test-access-deliverer"], expires = "2027-01-31T00:00:00Z" }
  }
  bedrock_web_identity = { issuer_url = "https://issuer.board.example.com", subject = "account:00000000-0000-0000-0000-000000000001", expires = "2027-01-31T00:00:00Z", thumbprints = ["cabd2a79a1076a31f21d253635cb039d4329a5e8"] }
  bedrock_invoker      = { expires = "2027-01-31T00:00:00Z" }
  bedrock_source_vpces = ["vpce-0123456789abcdef0", "vpce-0fedcba9876543210"]
  bastion              = true
  budget               = { amount = 250, emails = ["ops@example.com"] }
}

run "every_trust_pinned" {
  command = apply

  assert {
    condition     = length(aws_iam_role.this) == 17
    error_message = "Every kind of role is on here: cluster, node, the add-ons' four, EFS's, terraform, four workloads (one by IRSA), a record writer, two cluster-access roles, keyless Bedrock's and the bastion's."
  }

  # Web identity: aud and sub, each by StringEquals, sub one service account.
  assert {
    condition = alltrue(flatten([for p in values(output.trust_policies) : [
      for s in jsondecode(p).Statement :
      !contains(flatten([s.Action]), "sts:AssumeRoleWithWebIdentity") || (
        length([for c, v in try(s.Condition.StringEquals, {}) : c if endswith(c, ":aud") && v == "sts.amazonaws.com"]) == 1 &&
        length([for c, v in try(s.Condition.StringEquals, {}) : c if endswith(c, ":sub") && can(regex("^(system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+|account:[0-9a-f-]+)$", v))]) == 1
      )
    ]]))
    error_message = "A web-identity trust lacks <issuer>:aud = sts.amazonaws.com or <issuer>:sub = one service account."
  }

  # A federated principal is only ever assumed by web identity.
  assert {
    condition = alltrue(flatten([for p in values(output.trust_policies) : [
      for s in jsondecode(p).Statement :
      try(s.Principal.Federated, null) == null || flatten([s.Action]) == ["sts:AssumeRoleWithWebIdentity"]
    ]]))
    error_message = "A federated principal's statement allows more than AssumeRoleWithWebIdentity."
  }

  # Pod Identity: the cluster, namespace and service account, by session tag.
  assert {
    condition = alltrue(flatten([for p in values(output.trust_policies) : [
      for s in jsondecode(p).Statement :
      try(s.Principal.Service, null) != "pods.eks.amazonaws.com" || alltrue([
        for t in ["eks-cluster-name", "kubernetes-namespace", "kubernetes-service-account"] :
        can(regex("^[a-z0-9-]+$", s.Condition.StringEquals["aws:RequestTag/${t}"]))
      ])
    ]]))
    error_message = "A Pod Identity trust lacks its cluster, namespace or service-account condition."
  }

  assert {
    condition = alltrue(flatten([for p in values(output.trust_policies) : [
      for s in jsondecode(p).Statement :
      s.Principal != "*" && !contains(flatten([try(s.Principal.AWS, [])]), "*")
    ]]))
    error_message = "A trust names any principal."
  }

  # Another account's principal is an account root only with the one
  # principal it admits, by aws:PrincipalArn.
  assert {
    condition = alltrue(flatten([for p in values(output.trust_policies) : [
      for s in jsondecode(p).Statement :
      length(flatten([try(s.Principal.AWS, [])])) == 0 || (
        length(try(s.Condition.ArnEquals["aws:PrincipalArn"], [])) > 0 &&
        alltrue([for a in flatten([s.Condition.ArnEquals["aws:PrincipalArn"]]) : !strcontains(a, "*") && !endswith(a, ":root")])
      )
    ]]))
    error_message = "A trust naming an account's root admits no single principal by aws:PrincipalArn."
  }

  # The pins name the workloads they were given.
  assert {
    condition     = jsondecode(output.trust_policies["terraform"]).Statement[0].Condition.StringEquals["issuer.example.com:sub"] == "system:serviceaccount:afk-terraform:terraform"
    error_message = "The Terraform role's trust names its subject."
  }
  assert {
    condition     = jsondecode(output.trust_policies["pg_backup"]).Statement[0].Condition.StringEquals["oidc.eks.eu-west-2.amazonaws.com/id/EXAMPLE:sub"] == "system:serviceaccount:afk:afk-pg"
    error_message = "An IRSA role's trust names its own cluster's issuer and its service account."
  }
  assert {
    condition     = jsondecode(output.trust_policies["openbao"]).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-namespace"] == "openbao"
    error_message = "A Pod Identity role's trust names its namespace."
  }
  assert {
    condition     = jsondecode(output.trust_policies["bedrock"]).Statement[0].Condition.StringEquals["issuer.board.example.com:sub"] == "account:00000000-0000-0000-0000-000000000001"
    error_message = "The keyless Bedrock role's trust names its one account."
  }
  assert {
    condition     = jsondecode(output.trust_policies["access-operator"]).Statement[0].Principal.AWS == ["arn:aws:iam::111122223333:root", "arn:aws:iam::444455556666:root"]
    error_message = "A cluster-access role trusts its principals' accounts, pinned by aws:PrincipalArn."
  }
}

# afk's own issuer's provider names its thumbprints, so IAM needn't reach a
# board that isn't up yet. Another provider's are left to IAM, which shows
# as unknown at plan.
run "board_issuer_thumbprints" {
  command = plan

  assert {
    condition     = aws_iam_openid_connect_provider.this["issuer.board.example.com"].thumbprint_list == tolist(["cabd2a79a1076a31f21d253635cb039d4329a5e8"])
    error_message = "afk's own issuer's provider doesn't name the given thumbprints."
  }
}

run "least_privilege" {
  command = apply

  # EKS only on this account's one cluster.
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      !contains(flatten([s.Action]), "eks:*") || alltrue([for r in flatten([s.Resource]) : strcontains(r, "/afk-test")])
    ])
    error_message = "The Terraform role reaches EKS beyond its own cluster."
  }
  # No Route 53 zone change where the bootstrap holds the zone.
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      length([for a in flatten([s.Action]) : a if contains(["route53:*", "route53:CreateHostedZone", "route53:DeleteHostedZone"], a)]) == 0
    ])
    error_message = "The Terraform role may make or delete a zone the bootstrap holds."
  }
  # The Load Balancer Controller's policy is AWS's, with no blanket action.
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["load_balancer"].policy).Statement :
      !contains(flatten([s.Action]), "elasticloadbalancing:*")
    ])
    error_message = "The Load Balancer Controller holds elasticloadbalancing:*."
  }
  # A cluster user may only assume its roles, and expires.
  assert {
    condition = (
      jsondecode(aws_iam_user_policy.cluster["deliverer"].policy).Statement[0].Action == "sts:AssumeRole" &&
      jsondecode(aws_iam_user_policy.cluster["deliverer"].policy).Statement[1].Condition.DateGreaterThan["aws:CurrentTime"] == "2027-01-31T00:00:00Z"
    )
    error_message = "A cluster user may do more than assume its roles, or never expires."
  }
  # Only a workload with backup_head lists the backup bucket with no prefix
  # (Barman Cloud's bucket check), and only where s3:prefix is absent.
  assert {
    condition = (
      length([for k, p in aws_iam_role_policy.this : k if strcontains(p.policy, "BackupBucketHead")]) == 1 &&
      alltrue([for s in jsondecode(aws_iam_role_policy.this["pg_backup"].policy).Statement :
      s.Sid != "BackupBucketHead" || (s.Action == "s3:ListBucket" && s.Condition.Null["s3:prefix"] == "true")])
    )
    error_message = "A workload without backup_head lists the backup bucket unprefixed, or the head is wider than s3:ListBucket with no prefix."
  }
  # A secret is read only by the workloads that name it.
  assert {
    condition     = length([for k, p in aws_iam_role_policy.this : k if strcontains(p.policy, "secretsmanager:GetSecretValue")]) == 1
    error_message = "A role other than the one workload naming the secret may read it."
  }
}

run "terraform_role_never_changes_iam" {
  command = apply

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      s.Effect == "Deny" && contains(s.Action, "iam:Create*") && contains(s.Action, "iam:Put*") && contains(s.Action, "iam:Attach*")
    ])
    error_message = "The Terraform job's role denies itself every IAM change."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      s.Effect == "Deny" || length([for a in flatten([s.Action]) : a if startswith(a, "iam:") && !contains(["iam:PassRole", "iam:GetRole", "iam:ListAttachedRolePolicies", "iam:ListRolePolicies", "iam:CreateServiceLinkedRole"], a)]) == 0
    ])
    error_message = "The Terraform job's role is allowed IAM beyond passing and reading roles and making service-linked ones."
  }
  # A service-linked role only, for the named services, and the deny lifts for
  # nothing else.
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      s.Condition.StringEquals["iam:AWSServiceName"] == local.service_linked
      if s.Effect == "Allow" && contains(flatten([s.Action]), "iam:CreateServiceLinkedRole")
    ])
    error_message = "The Terraform job's role makes service-linked roles for the named services alone."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.this["terraform"].policy).Statement :
      keys(s.Condition) == ["StringNotEquals"] && keys(s.Condition.StringNotEquals) == ["iam:AWSServiceName"]
      if s.Effect == "Deny" && contains(flatten([s.Action]), "iam:Create*")
    ])
    error_message = "The deny on IAM changes lifts only for the named services' service-linked roles."
  }
}

# Before the cluster exists, its IRSA roles and its issuer's provider wait.
run "irsa_waits_for_the_cluster" {
  command = apply
  variables {
    cluster_oidc_issuer_url = ""
  }

  assert {
    condition     = !contains(keys(aws_iam_role.this), "pg_backup") && !contains(keys(aws_iam_openid_connect_provider.this), "oidc.eks.eu-west-2.amazonaws.com/id/EXAMPLE") && length(aws_iam_openid_connect_provider.this) == 2
    error_message = "An IRSA role and its cluster's provider wait for the cluster's issuer; the delivering issuer's and afk's own are there."
  }
}

# A cell's account: no seal, no backups, no EFS, no workloads.
run "cell_account" {
  command = apply
  variables {
    backup_bucket        = null
    seal_key             = false
    efs                  = false
    workloads            = {}
    record_writers       = {}
    dns_zone_name        = null
    hosted_zone          = false
    secrets              = {}
    cluster_access       = {}
    cluster_users        = {}
    bedrock_web_identity = null
    bastion              = false
  }

  assert {
    condition     = length(aws_iam_role.this) == 7 && length(aws_kms_key.this) == 2
    error_message = "A cell's account has EKS's roles and the Terraform role, and the disks and state keys."
  }
}

run "subject_wildcard_refused" {
  command = plan
  variables {
    terraform = {
      issuer_url     = "https://issuer.example.com"
      subject        = "system:serviceaccount:afk-terraform:*"
      state_prefixes = ["hub/"]
    }
  }
  expect_failures = [var.terraform]
}

run "workload_wildcard_refused" {
  command = plan
  variables {
    workloads = { any = { namespace = "*", service_account = "default" } }
  }
  expect_failures = [var.workloads]
}

# Step ① (AFK-2148): Bedrock's invoke actions only through the named
# endpoints, for both the keyless role and the invoke-only user; and the
# bastion's role is an SSM managed instance and nothing more.
run "closed_network" {
  command = apply

  assert {
    condition = alltrue([for p in [aws_iam_role_policy.this["bedrock"].policy, aws_iam_user_policy.bedrock[0].policy] :
      length([for s in jsondecode(p).Statement : s if
        s.Sid == "OnlyThroughEndpoints" && s.Effect == "Deny" &&
        s.Condition.StringNotEquals["aws:SourceVpce"] == ["vpce-0123456789abcdef0", "vpce-0fedcba9876543210"]
      ]) == 1
    ])
    error_message = "A Bedrock credential may invoke models off the named endpoints."
  }
  assert {
    condition = (
      jsondecode(output.trust_policies["bastion"]).Statement[0].Principal.Service == "ec2.amazonaws.com" &&
      [for k, a in aws_iam_role_policy_attachment.this : a.policy_arn if a.role == aws_iam_role.this["bastion"].name] == ["arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"] &&
      !contains(keys(aws_iam_role_policy.this), "bastion")
    )
    error_message = "The bastion's role is more than an SSM managed instance."
  }
}

# Step ② (AFK-2149): the nodes and a cell's Zot make cached repositories only
# under the pull-through cache's prefixes, and a cell's agent trades a token
# that reads the domain's repositories and writes none.
run "registries" {
  command = apply
  variables {
    ecr_pull_through = ["docker-hub", "quay"]
    workloads = {
      zot   = { namespace = "afk-cell-test", service_account = "afk-cell-zot", ecr_pull = true }
      agent = { namespace = "afk-cell-test", service_account = "afk-cell-agent", codeartifact = true }
    }
  }

  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.this["node"].policy).Statement : s.Resource if contains(s.Action, "ecr:CreateRepository")] == [[
      "arn:aws:ecr:eu-west-2:111122223333:repository/docker-hub/*",
      "arn:aws:ecr:eu-west-2:111122223333:repository/quay/*",
    ]]
    error_message = "The nodes make a cached repository only under the cache's prefixes."
  }
  assert {
    condition = alltrue([for s in jsondecode(aws_iam_role_policy.this["zot"].policy).Statement :
    s.Action == "ecr:GetAuthorizationToken" || alltrue([for r in s.Resource : can(regex("^arn:aws:ecr:eu-west-2:111122223333:repository/(docker-hub|quay)/\\*$", r))])])
    error_message = "Zot reads and caches only under the cache's prefixes."
  }
  assert {
    condition = (
      length([for k, p in aws_iam_role_policy.this : k if strcontains(p.policy, "codeartifact:")]) == 1 &&
      alltrue([for s in jsondecode(aws_iam_role_policy.this["agent"].policy).Statement :
        length([for a in flatten([s.Action]) : a if can(regex("(Publish|Put|Delete|Write|Update|Create|Associate)", a))]) == 0
      ]) &&
      [for s in jsondecode(aws_iam_role_policy.this["agent"].policy).Statement : s.Condition if s.Sid == "CodeArtifactBearer"] == [{ StringEquals = { "sts:AWSServiceName" = "codeartifact.amazonaws.com" } }]
    )
    error_message = "Only the agent trades a CodeArtifact token, whose role writes nothing and mints bearer tokens for CodeArtifact alone."
  }
}
