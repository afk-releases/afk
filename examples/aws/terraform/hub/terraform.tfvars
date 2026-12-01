region     = "eu-west-2"
account_id = "111111111111"

# The hub bootstrap's outputs, by value.
roles = {
  cluster            = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-cluster"
  node               = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-node"
  vpc_cni            = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-vpc-cni"
  ebs_csi            = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-ebs-csi"
  efs_csi            = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-efs-csi"
  load_balancer      = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-load-balancer"
  cluster_autoscaler = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-cluster-autoscaler"
}
pod_identities = {
  openbao          = { namespace = "openbao", service_account = "openbao", role_arn = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-openbao" }
  cert_manager     = { namespace = "cert-manager", service_account = "cert-manager", role_arn = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-cert-manager" }
  pg_backup        = { namespace = "afk", service_account = "afk-pg", role_arn = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-pg-backup" }
  pg_restore_drill = { namespace = "afk-restore-drill", service_account = "afk-pg-drill", role_arn = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-pg-restore-drill" }
}
disks_key_arn = "arn:aws:kms:eu-west-2:111111111111:key/00000000-0000-0000-0000-000000000000"

hosted_zone_id = "Z00000000000000000000"

# The hub bootstrap's cluster_access_role_arns.
admins = {
  deliverer = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-access-deliverer"
  operator  = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-access-operator"
}

# The cell account, whose endpoint reaches the door (step ①).
cell_account_ids = ["222222222222"]

# The cell bootstrap's Bedrock user, which Check signs as: the hub's Bedrock
# endpoint admits it alone.
bedrock_principal_arns = ["arn:aws:iam::222222222222:user/afk/afk-example-cell/afk-example-cell-bedrock"]
