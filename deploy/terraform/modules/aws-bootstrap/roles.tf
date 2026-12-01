# Every IAM role the installation has in this account, as one map, each with
# its trust, the AWS managed policies it holds and its own policy. Every trust
# a workload assumes is pinned to that one workload, since otherwise any pod
# on the cluster could assume the role:
#
# - by web identity (the Terraform job's, and IRSA), to `<issuer>:aud` =
#   sts.amazonaws.com and `<issuer>:sub` = its one service account;
# - by Pod Identity, to its cluster, namespace and service account, through
#   the session tags EKS Pod Identity sets.
#
# tests/trust.tftest.hcl fails any role here whose trust isn't, and the
# landing's `terraform` check fails an aws_iam_role anywhere else.

locals {
  # The services whose service-linked roles the Terraform role may make, as
  # a first apply in a new account needs them: EKS and its node groups (and
  # their Auto Scaling groups), and EFS with its backups.
  service_linked = [
    "eks.amazonaws.com", "eks-nodegroup.amazonaws.com", "autoscaling.amazonaws.com",
    "elasticfilesystem.amazonaws.com", "backup.amazonaws.com",
  ]

  issuer_host  = trimprefix(var.terraform.issuer_url, "https://")
  cluster_host = trimprefix(var.cluster_oidc_issuer_url, "https://")

  irsa = { for k, w in var.workloads : k => w if w.identity == "irsa" && var.cluster_oidc_issuer_url != "" }
  pods = { for k, w in var.workloads : k => w if w.identity == "pod_identity" }

  # The issuers a trust here names: the delivering cluster's, and this
  # account's own cluster's once an IRSA role needs it. One issuer, where the
  # job runs in the cluster it builds, is one provider.
  bedrock_host = var.bedrock_web_identity == null ? "" : trimprefix(var.bedrock_web_identity.issuer_url, "https://")
  oidc_hosts   = toset(compact([local.issuer_host, length(local.irsa) > 0 ? local.cluster_host : "", local.bedrock_host]))

  managed = "arn:${local.partition}:iam::aws:policy"
  key_arn = { for k, key in aws_kms_key.this : k => key.arn }
  bucket  = { for k, b in local.buckets : k => "arn:${local.partition}:s3:::${b.name}" }

  # Read before a workload's grants are filtered, so present where absent.
  backups_bucket = try(local.bucket.backups, "")
  backups_key    = try(local.key_arn.backups, "")
  seal_key       = try(local.key_arn.seal, "")

  # This account's cluster, and what EKS names under it.
  eks_arn = "arn:${local.partition}:eks:${local.region}:${local.account}"
  eks_cluster_resources = [
    "${local.eks_arn}:cluster/${var.cluster_name}",
    "${local.eks_arn}:nodegroup/${var.cluster_name}/*",
    "${local.eks_arn}:addon/${var.cluster_name}/*",
    "${local.eks_arn}:access-entry/${var.cluster_name}/*",
    "${local.eks_arn}:podidentityassociation/${var.cluster_name}/*",
  ]
  # The zone the Terraform job writes records in: the one made here, else
  # whichever its root makes.
  zone_resource = var.hosted_zone ? "arn:${local.partition}:route53:::hostedzone/${aws_route53_zone.this[0].zone_id}" : "arn:${local.partition}:route53:::hostedzone/*"
  tag_key       = "afk"
}

resource "aws_iam_openid_connect_provider" "this" {
  for_each       = local.oidc_hosts
  url            = "https://${each.value}"
  client_id_list = ["sts.amazonaws.com"]
  # Only afk's own issuer names thumbprints, so a board not up at bootstrap
  # needn't answer; every other provider is made as before, by IAM reaching
  # its issuer.
  thumbprint_list = each.value == local.bedrock_host ? try(var.bedrock_web_identity.thumbprints, null) : null
  tags            = var.tags
}

resource "aws_iam_service_linked_role" "this" {
  for_each         = var.service_linked_roles
  aws_service_name = each.value
  tags             = var.tags
}

# The trusts.
locals {
  web_identity = { for host in setunion(local.oidc_hosts, [local.issuer_host]) : host => {
    federated = "arn:${local.partition}:iam::${local.account}:oidc-provider/${host}"
  } }

  trust_web = { for k, t in merge(
    { terraform = { host = local.issuer_host, subject = var.terraform.subject } },
    { for k, w in local.irsa : k => { host = local.cluster_host, subject = "system:serviceaccount:${w.namespace}:${w.service_account}" } },
    { for k, b in { bedrock = var.bedrock_web_identity } : k => { host = local.bedrock_host, subject = b.subject } if b != null },
    ) : k => {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "WebIdentity"
      Effect    = "Allow"
      Principal = { Federated = local.web_identity[t.host].federated }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = { StringEquals = {
        "${t.host}:aud" = "sts.amazonaws.com"
        "${t.host}:sub" = t.subject
      } }
    }]
  } }

  # The cluster's add-ons and controllers, then afk's parts, each by one
  # namespace and service account.
  pod_subjects = merge(
    {
      vpc_cni            = { namespace = "kube-system", service_account = "aws-node" }
      ebs_csi            = { namespace = "kube-system", service_account = "ebs-csi-controller-sa" }
      load_balancer      = { namespace = "kube-system", service_account = "aws-load-balancer-controller" }
      cluster_autoscaler = { namespace = "kube-system", service_account = "cluster-autoscaler" }
    },
    { for k, v in { efs_csi = { namespace = "kube-system", service_account = "efs-csi-controller-sa" } } : k => v if var.efs },
    { for k, w in local.pods : k => { namespace = w.namespace, service_account = w.service_account } },
  )

  trust_pod = { for k, s in local.pod_subjects : k => {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "PodIdentity"
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Condition = { StringEquals = {
        "aws:SourceAccount"                         = local.account
        "aws:RequestTag/eks-cluster-name"           = var.cluster_name
        "aws:RequestTag/kubernetes-namespace"       = s.namespace
        "aws:RequestTag/kubernetes-service-account" = s.service_account
      } }
    }]
  } }

  trust_service = { for k, svc in { cluster = "eks.amazonaws.com", node = "ec2.amazonaws.com", bastion = "ec2.amazonaws.com" } : k => {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "Service"
      Effect    = "Allow"
      Principal = { Service = svc }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  } }

  # Another account's principals, named by aws:PrincipalArn under their
  # account's root: IAM checks a principal ARN in a trust exists when the
  # trust is written, so naming the role or user itself would make one
  # account wait for the other's bootstrap. The condition still admits that
  # one ARN alone.
  trust_principals = { for k, arns in merge(
    { for k, w in var.record_writers : "records-${k}" => [w.principal_arn] },
    { for k, a in var.cluster_access : "access-${k}" => a.principal_arns },
    ) : k => {
    Version = "2012-10-17"
    Statement = [{
      Sid       = "NamedPrincipals"
      Effect    = "Allow"
      Principal = { AWS = distinct([for a in arns : "arn:${local.partition}:iam::${split(":", a)[4]}:root"]) }
      Action    = "sts:AssumeRole"
      Condition = { ArnEquals = { "aws:PrincipalArn" = arns } }
    }]
  } }
}

# What each role may do beyond the managed policies.
locals {
  statements_terraform = concat(
    [
      {
        Sid       = "StateList"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.bucket.state
        Condition = { StringLike = { "s3:prefix" = [for p in var.terraform.state_prefixes : "${p}*"] } }
      },
      {
        Sid      = "State"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = [for p in var.terraform.state_prefixes : "${local.bucket.state}/${p}*"]
      },
      {
        Sid      = "StateKey"
        Effect   = "Allow"
        Action   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
        Resource = local.key_arn.state
      },
      {
        Sid      = "DisksKey"
        Effect   = "Allow"
        Action   = ["kms:DescribeKey", "kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]
        Resource = local.key_arn.disks
      },
      {
        Sid       = "DisksKeyGrants"
        Effect    = "Allow"
        Action    = ["kms:CreateGrant", "kms:ListGrants", "kms:RevokeGrant"]
        Resource  = local.key_arn.disks
        Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } }
      },
      # The cluster, its nodes and add-ons, EFS and the zone's records, each
      # as narrow as its first apply allows (AFK-2146). EKS by ARN: this
      # account's one cluster and what it names under it.
      {
        Sid      = "Read"
        Effect   = "Allow"
        Action   = ["eks:Describe*", "eks:List*", "elasticfilesystem:Describe*", "elasticloadbalancing:Describe*", "route53:ListHostedZones", "route53:GetChange", "autoscaling:Describe*", "kms:ListAliases", "sts:GetCallerIdentity"]
        Resource = "*"
      },
      {
        Sid      = "Cluster"
        Effect   = "Allow"
        Action   = "eks:*"
        Resource = local.eks_cluster_resources
      },
      {
        Sid      = "AccessPolicies"
        Effect   = "Allow"
        Action   = ["eks:AssociateAccessPolicy", "eks:DisassociateAccessPolicy", "eks:ListAssociatedAccessPolicies"]
        Resource = "arn:${local.partition}:eks::aws:cluster-access-policy/*"
      },
      # The network and the nodes. EC2 stays broad in this account's Region:
      # its create calls each authorise the VPC, subnets and groups they
      # touch, which carry no tag at request time, so a tag condition would
      # refuse the first apply, and no IAM change can be made from here to
      # mend it. The rest of the account holds nothing else.
      {
        Sid       = "Network"
        Effect    = "Allow"
        Action    = "ec2:*"
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
      },
      # EFS: made only with the installation's tag, and changed only where it
      # carries it.
      {
        Sid       = "FilesystemsCreate"
        Effect    = "Allow"
        Action    = ["elasticfilesystem:CreateFileSystem", "elasticfilesystem:TagResource"]
        Resource  = "*"
        Condition = { "Null" = { "aws:RequestTag/${local.tag_key}" = "false" } }
      },
      {
        Sid       = "Filesystems"
        Effect    = "Allow"
        Action    = "elasticfilesystem:*"
        Resource  = "*"
        Condition = { "Null" = { "aws:ResourceTag/${local.tag_key}" = "false" } }
      },
      # Records in the zone, and its tags: never a new zone where the
      # bootstrap makes it.
      {
        Sid      = "Zone"
        Effect   = "Allow"
        Action   = var.hosted_zone ? ["route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:ChangeResourceRecordSets", "route53:ListTagsForResource"] : ["route53:*"]
        Resource = var.hosted_zone ? [local.zone_resource] : ["*"]
      },
      {
        Sid      = "EksImages"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParameters"]
        Resource = "arn:${local.partition}:ssm:*::parameter/aws/service/*"
      },
      {
        Sid      = "ControlPlaneLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:PutRetentionPolicy", "logs:ListTagsForResource", "logs:TagResource", "logs:DeleteLogGroup"]
        Resource = ["arn:${local.partition}:logs:${local.region}:${local.account}:log-group:/aws/eks/${var.cluster_name}/*"]
      },
      {
        Sid      = "LogGroups"
        Effect   = "Allow"
        Action   = "logs:DescribeLogGroups"
        Resource = "*"
      },
      # Only this bootstrap's roles, and only to EKS and its nodes.
      {
        Sid       = "PassOwnRoles"
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = "arn:${local.partition}:iam::${local.account}:role${local.path}*"
        Condition = { StringEquals = { "iam:PassedToService" = ["eks.amazonaws.com", "pods.eks.amazonaws.com", "ec2.amazonaws.com"] } }
      },
      {
        Sid      = "ReadOwnRoles"
        Effect   = "Allow"
        Action   = ["iam:GetRole", "iam:ListAttachedRolePolicies", "iam:ListRolePolicies"]
        Resource = "arn:${local.partition}:iam::${local.account}:role${local.path}*"
      },
      # The service-linked roles EKS's node groups and EFS's backups make in a
      # new account the first time, which AWS checks the caller may read and
      # create. Only those services' roles, which carry AWS's own policies.
      {
        Sid      = "ReadServiceLinkedRoles"
        Effect   = "Allow"
        Action   = "iam:GetRole"
        Resource = "arn:${local.partition}:iam::${local.account}:role/aws-service-role/*"
      },
      {
        Sid       = "MakeServiceLinkedRoles"
        Effect    = "Allow"
        Action    = "iam:CreateServiceLinkedRole"
        Resource  = "arn:${local.partition}:iam::${local.account}:role/aws-service-role/*"
        Condition = { StringEquals = { "iam:AWSServiceName" = local.service_linked } }
      },
      # Everything else in IAM stays the bootstrap's. A key a call lacks reads
      # as not equal, so this denies every Create but those service roles.
      {
        Sid    = "NoIAMChanges"
        Effect = "Deny"
        Action = [
          "iam:Add*", "iam:Attach*", "iam:Create*", "iam:Delete*", "iam:Detach*", "iam:Put*",
          "iam:Remove*", "iam:Set*", "iam:Tag*", "iam:Untag*", "iam:Update*", "iam:Upload*",
        ]
        Resource  = "*"
        Condition = { StringNotEquals = { "iam:AWSServiceName" = local.service_linked } }
      },
    ],
    [for s in [{
      Sid      = "AssumeNamed"
      Effect   = "Allow"
      Action   = "sts:AssumeRole"
      Resource = var.terraform.assumable_role_arns
    }] : s if length(var.terraform.assumable_role_arns) > 0],
  )

  # The repositories ECR makes under the pull-through cache's prefixes
  # (AFK-2149), on the first pull of each image.
  pull_through_repositories = [for p in var.ecr_pull_through : "arn:${local.partition}:ecr:${local.region}:${local.account}:repository/${p}/*"]

  statements_node = [for s in [{
    Sid      = "PullThroughFirst"
    Effect   = "Allow"
    Action   = ["ecr:BatchImportUpstreamImage", "ecr:CreateRepository"]
    Resource = local.pull_through_repositories
  }] : s if length(var.ecr_pull_through) > 0]

  statements_ebs = [
    {
      Sid      = "DisksKey"
      Effect   = "Allow"
      Action   = ["kms:DescribeKey", "kms:Encrypt", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]
      Resource = local.key_arn.disks
    },
    {
      Sid       = "DisksKeyGrants"
      Effect    = "Allow"
      Action    = ["kms:CreateGrant", "kms:ListGrants", "kms:RevokeGrant"]
      Resource  = local.key_arn.disks
      Condition = { Bool = { "kms:GrantIsForAWSResource" = "true" } }
    },
  ]

  # The AWS Load Balancer Controller's: AWS's own published policy for the
  # controller cluster-base installs (v3.6.2's docs/install/iam_policy.json,
  # sha256 16f232c9...), kept as AWS writes it, its partition made this one's.
  statements_load_balancer = jsondecode(replace(file("${path.module}/policies/load-balancer-controller-v3.6.2.json"), "arn:aws:", "arn:${local.partition}:")).Statement

  # Cluster Autoscaler's: read the groups, and move only this cluster's.
  statements_cluster_autoscaler = [
    {
      Sid    = "Read"
      Effect = "Allow"
      Action = [
        "autoscaling:DescribeAutoScalingGroups", "autoscaling:DescribeAutoScalingInstances",
        "autoscaling:DescribeLaunchConfigurations", "autoscaling:DescribeScalingActivities", "autoscaling:DescribeTags",
        "ec2:DescribeImages", "ec2:DescribeInstanceTypes", "ec2:DescribeLaunchTemplateVersions",
        "ec2:GetInstanceTypesFromInstanceRequirements", "eks:DescribeNodegroup",
      ]
      Resource = "*"
    },
    {
      Sid       = "ScaleOwnGroups"
      Effect    = "Allow"
      Action    = ["autoscaling:SetDesiredCapacity", "autoscaling:TerminateInstanceInAutoScalingGroup"]
      Resource  = "*"
      Condition = { StringEquals = { "aws:ResourceTag/k8s.io/cluster-autoscaler/${var.cluster_name}" = "owned" } }
    },
  ]

  statements_workload = { for k, w in var.workloads : k => concat(
    [for s in [{
      Sid      = "Seal"
      Effect   = "Allow"
      Action   = ["kms:Encrypt", "kms:Decrypt", "kms:DescribeKey"]
      Resource = local.seal_key
    }] : s if w.seal],
    [for s in [
      {
        Sid       = "BackupList"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.backups_bucket
        Condition = { StringLike = { "s3:prefix" = ["${coalesce(w.backup_prefix, "-")}*"] } }
      },
      {
        Sid      = "Backups"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${local.backups_bucket}/${coalesce(w.backup_prefix, "-")}*"
      },
      {
        Sid      = "BackupsKey"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = local.backups_key
      },
    ] : s if w.backup_prefix != null],
    [for s in [
      {
        Sid       = "BackupReadList"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.backups_bucket
        Condition = { StringLike = { "s3:prefix" = ["${coalesce(w.backup_read_prefix, "-")}*"] } }
      },
      {
        Sid      = "BackupRead"
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${local.backups_bucket}/${coalesce(w.backup_read_prefix, "-")}*"
      },
      {
        Sid      = "BackupReadKey"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = local.backups_key
      },
    ] : s if w.backup_read_prefix != null],
    # HeadBucket is authorised as s3:ListBucket with no s3:prefix, so a
    # prefix-bound list refuses Barman Cloud's bucket check (AFK-2146).
    [for s in [{
      Sid       = "BackupBucketHead"
      Effect    = "Allow"
      Action    = "s3:ListBucket"
      Resource  = local.backups_bucket
      Condition = { Null = { "s3:prefix" = "true" } }
    }] : s if w.backup_head],
    [for s in [
      {
        Sid      = "Zones"
        Effect   = "Allow"
        Action   = ["route53:ListHostedZones", "route53:ListHostedZonesByName", "route53:GetChange"]
        Resource = "*"
      },
      {
        Sid      = "Records"
        Effect   = "Allow"
        Action   = "route53:ListResourceRecordSets"
        Resource = "arn:${local.partition}:route53:::hostedzone/*"
      },
      {
        Sid      = "AcmeChallenges"
        Effect   = "Allow"
        Action   = "route53:ChangeResourceRecordSets"
        Resource = local.zone_resource
        Condition = {
          "ForAllValues:StringEquals" = { "route53:ChangeResourceRecordSetsRecordTypes" = ["TXT"] }
          "ForAllValues:StringLike" = { "route53:ChangeResourceRecordSetsNormalizedRecordNames" = [
            "_acme-challenge.${coalesce(var.dns_zone_name, "-")}",
            "_acme-challenge.*.${coalesce(var.dns_zone_name, "-")}",
          ] }
        }
      },
    ] : s if w.dns],
    [for s in [
      {
        Sid      = "EcrToken"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid      = "PullThrough"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability", "ecr:BatchImportUpstreamImage", "ecr:CreateRepository"]
        Resource = local.pull_through_repositories
      },
    ] : s if w.ecr_pull && length(var.ecr_pull_through) > 0],
    # A token for the domain, which reads its repositories and writes none:
    # the gateway puts it in, read-only, for what a cell's pods install.
    [for s in [
      {
        Sid      = "CodeArtifactToken"
        Effect   = "Allow"
        Action   = "codeartifact:GetAuthorizationToken"
        Resource = "arn:${local.partition}:codeartifact:${local.region}:${local.account}:domain/${var.name}"
      },
      {
        Sid       = "CodeArtifactBearer"
        Effect    = "Allow"
        Action    = "sts:GetServiceBearerToken"
        Resource  = "*"
        Condition = { StringEquals = { "sts:AWSServiceName" = "codeartifact.amazonaws.com" } }
      },
      {
        Sid      = "CodeArtifactRead"
        Effect   = "Allow"
        Action   = ["codeartifact:ReadFromRepository", "codeartifact:GetRepositoryEndpoint"]
        Resource = "arn:${local.partition}:codeartifact:${local.region}:${local.account}:repository/${var.name}/*"
      },
    ] : s if w.codeartifact],
    [for s in [
      {
        Sid      = "Secrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
        Resource = [for k in w.secrets : aws_secretsmanager_secret.this[k].arn]
      },
      {
        Sid      = "SecretsKey"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = try(local.key_arn.secrets, "")
      },
    ] : s if length(w.secrets) > 0],
  ) }

  record_zone = { for k, w in var.record_writers : k => w.zone_id != "" ? w.zone_id : try(aws_route53_zone.this[0].zone_id, "") }

  statements_records = { for k, w in var.record_writers : "records-${k}" => [
    {
      Sid      = "Zone"
      Effect   = "Allow"
      Action   = ["route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:ListTagsForResource"]
      Resource = "arn:${local.partition}:route53:::hostedzone/${local.record_zone[k]}"
    },
    {
      Sid      = "Changes"
      Effect   = "Allow"
      Action   = "route53:GetChange"
      Resource = "arn:${local.partition}:route53:::change/*"
    },
    {
      Sid      = "OwnRecords"
      Effect   = "Allow"
      Action   = "route53:ChangeResourceRecordSets"
      Resource = "arn:${local.partition}:route53:::hostedzone/${local.record_zone[k]}"
      Condition = {
        "ForAllValues:StringEquals" = { "route53:ChangeResourceRecordSetsRecordTypes" = ["A", "CNAME"] }
        "ForAllValues:StringLike"   = { "route53:ChangeResourceRecordSetsNormalizedRecordNames" = [for s in w.suffixes : "*.${s}"] }
      }
    },
  ] }
}

locals {
  statements_access = [{
    Sid      = "DescribeCluster"
    Effect   = "Allow"
    Action   = "eks:DescribeCluster"
    Resource = "${local.eks_arn}:cluster/${var.cluster_name}"
  }]

  # Step ① (AFK-2148): Bedrock's invoke actions only through the closed
  # network's endpoints, where bedrock_source_vpces names them.
  statements_source_vpces = [for s in [{
    Sid       = "OnlyThroughEndpoints"
    Effect    = "Deny"
    Action    = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    Resource  = "*"
    Condition = { StringNotEquals = { "aws:SourceVpce" = var.bedrock_source_vpces } }
  }] : s if length(var.bedrock_source_vpces) > 0]

  statements_bedrock = [for s in concat([
    {
      Sid    = "InvokeClaude"
      Effect = "Allow"
      Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      Resource = [
        "arn:${local.partition}:bedrock:*::foundation-model/anthropic.*",
        "arn:${local.partition}:bedrock:*:${local.account}:inference-profile/*anthropic.*",
      ]
    },
    {
      Sid      = "ReadProfiles"
      Effect   = "Allow"
      Action   = ["bedrock:GetInferenceProfile", "bedrock:ListInferenceProfiles", "bedrock:GetFoundationModel", "bedrock:ListFoundationModels"]
      Resource = "*"
    },
    {
      Sid       = "Expires"
      Effect    = "Deny"
      Action    = "*"
      Resource  = "*"
      Condition = { DateGreaterThan = { "aws:CurrentTime" = try(var.bedrock_web_identity.expires, "") } }
    },
  ], local.statements_source_vpces) : s if var.bedrock_web_identity != null]
}

locals {
  roles = merge(
    {
      cluster = { trust = local.trust_service.cluster, managed = ["AmazonEKSClusterPolicy"], statements = [] }
      node    = { trust = local.trust_service.node, managed = ["AmazonEKSWorkerNodePolicy", "AmazonEC2ContainerRegistryPullOnly"], statements = local.statements_node }

      vpc_cni            = { trust = local.trust_pod.vpc_cni, managed = ["AmazonEKS_CNI_Policy"], statements = [] }
      ebs_csi            = { trust = local.trust_pod.ebs_csi, managed = ["service-role/AmazonEBSCSIDriverPolicy"], statements = local.statements_ebs }
      load_balancer      = { trust = local.trust_pod.load_balancer, managed = [], statements = local.statements_load_balancer }
      cluster_autoscaler = { trust = local.trust_pod.cluster_autoscaler, managed = [], statements = local.statements_cluster_autoscaler }

      terraform = { trust = local.trust_web.terraform, managed = [], statements = local.statements_terraform }
    },
    { for k in ["efs_csi"] : k => { trust = local.trust_pod[k], managed = ["service-role/AmazonEFSCSIDriverPolicy"], statements = [] } if var.efs },
    { for k, w in local.pods : k => { trust = local.trust_pod[k], managed = [], statements = local.statements_workload[k] } },
    { for k, w in local.irsa : k => { trust = local.trust_web[k], managed = [], statements = local.statements_workload[k] } },
    { for k, w in var.record_writers : "records-${k}" => { trust = local.trust_principals["records-${k}"], managed = [], statements = local.statements_records["records-${k}"] } },
    { for k, a in var.cluster_access : "access-${k}" => { trust = local.trust_principals["access-${k}"], managed = [], statements = local.statements_access } },
    { for k in ["bedrock"] : k => { trust = local.trust_web[k], managed = [], statements = local.statements_bedrock } if var.bedrock_web_identity != null },
    { for k in ["bastion"] : k => { trust = local.trust_service[k], managed = ["AmazonSSMManagedInstanceCore"], statements = [] } if var.bastion },
  )
}

resource "aws_iam_role" "this" {
  for_each             = local.roles
  name                 = "${var.name}-${replace(each.key, "_", "-")}"
  path                 = local.path
  assume_role_policy   = jsonencode(each.value.trust)
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = !contains(keys(var.workloads), "terraform") && !anytrue([for k in keys(var.workloads) : contains(["cluster", "node", "vpc_cni", "ebs_csi", "efs_csi", "load_balancer", "cluster_autoscaler", "bedrock", "bastion"], k) || startswith(k, "records-") || startswith(k, "access-")])
      error_message = "A workload's key names one of the bootstrap's own roles."
    }
    precondition {
      condition     = !anytrue([for w in var.workloads : w.dns]) || var.dns_zone_name != null
      error_message = "A workload with dns needs dns_zone_name."
    }
    precondition {
      condition     = !anytrue([for w in var.workloads : w.seal]) || var.seal_key
      error_message = "A workload with seal needs seal_key."
    }
    precondition {
      condition     = alltrue(flatten([for w in var.workloads : [for k in w.secrets : contains(keys(var.secrets), k)]]))
      error_message = "A workload's secrets name the bootstrap's own secrets, by key."
    }
    precondition {
      condition     = !var.hosted_zone || var.dns_zone_name != null
      error_message = "hosted_zone makes dns_zone_name's zone, so it needs dns_zone_name."
    }
    precondition {
      condition     = !anytrue([for w in var.workloads : w.backup_prefix != null || w.backup_read_prefix != null]) || var.backup_bucket != null
      error_message = "A workload with a backup prefix needs backup_bucket."
    }
  }

  depends_on = [aws_iam_openid_connect_provider.this, aws_iam_service_linked_role.this]
}

resource "aws_iam_role_policy" "this" {
  for_each = { for k, r in local.roles : k => r if length(r.statements) > 0 }
  name     = "afk"
  role     = aws_iam_role.this[each.key].id
  policy   = jsonencode({ Version = "2012-10-17", Statement = each.value.statements })
}

resource "aws_iam_role_policy_attachment" "this" {
  for_each   = merge([for k, r in local.roles : { for p in r.managed : "${k}/${p}" => { role = k, policy = p } }]...)
  role       = aws_iam_role.this[each.value.role].name
  policy_arn = "${local.managed}/${each.value.policy}"
}

# The bastion's instance profile (AFK-2148): eks-hub's bastion runs as its
# role, which may only be an SSM managed instance, so people port-forward to an
# internal door through it.
resource "aws_iam_instance_profile" "bastion" {
  count = var.bastion ? 1 : 0
  name  = "${var.name}-bastion"
  path  = local.path
  role  = aws_iam_role.this["bastion"].name
  tags  = var.tags
}

# The users whose keys reach a cluster's API through cluster_access roles:
# each may only assume those, until it expires. Terraform makes no key.
resource "aws_iam_user" "cluster" {
  for_each = var.cluster_users
  name     = "${var.name}-${each.key}"
  path     = local.path
  tags     = var.tags
}

resource "aws_iam_user_policy" "cluster" {
  for_each = var.cluster_users
  name     = "afk"
  user     = aws_iam_user.cluster[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "AssumeClusterAccess"
        Effect   = "Allow"
        Action   = "sts:AssumeRole"
        Resource = each.value.role_arns
      },
      {
        Sid       = "Expires"
        Effect    = "Deny"
        Action    = "*"
        Resource  = "*"
        Condition = { DateGreaterThan = { "aws:CurrentTime" = each.value.expires } }
      },
    ]
  })
}

# The cell's gateway's Bedrock key's user (AFK-1078), until the gateway signs
# as its own role. Terraform makes no access key for it, so none is in state.
resource "aws_iam_user" "bedrock" {
  count = var.bedrock_invoker == null ? 0 : 1
  name  = "${var.name}-bedrock"
  path  = local.path
  tags  = var.tags
}

resource "aws_iam_user_policy" "bedrock" {
  count = var.bedrock_invoker == null ? 0 : 1
  name  = "afk"
  user  = aws_iam_user.bedrock[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid    = "InvokeClaude"
        Effect = "Allow"
        Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
        Resource = [
          "arn:${local.partition}:bedrock:*::foundation-model/anthropic.*",
          "arn:${local.partition}:bedrock:*:${local.account}:inference-profile/*anthropic.*",
        ]
      },
      {
        Sid      = "ReadProfiles"
        Effect   = "Allow"
        Action   = ["bedrock:GetInferenceProfile", "bedrock:ListInferenceProfiles", "bedrock:GetFoundationModel", "bedrock:ListFoundationModels"]
        Resource = "*"
      },
      {
        Sid       = "Expires"
        Effect    = "Deny"
        Action    = "*"
        Resource  = "*"
        Condition = { DateGreaterThan = { "aws:CurrentTime" = var.bedrock_invoker.expires } }
      },
    ], local.statements_source_vpces)
  })
}
