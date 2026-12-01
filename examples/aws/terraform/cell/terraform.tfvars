region         = "eu-west-2"
account_id     = "222222222222"
hub_account_id = "111111111111"

hub_records_role_arn = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-records-example"
hub_zone_id          = "Z00000000000000000000"

# The cell bootstrap's outputs, by value.
roles = {
  cluster            = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-cluster"
  node               = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-node"
  vpc_cni            = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-vpc-cni"
  ebs_csi            = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-ebs-csi"
  load_balancer      = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-load-balancer"
  cluster_autoscaler = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-cluster-autoscaler"
}
pod_identities = {
  zot   = { namespace = "afk-cell-example", service_account = "afk-cell-zot", role_arn = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-zot" }
  agent = { namespace = "afk-cell-example", service_account = "afk-cell-agent", role_arn = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-agent" }
}
disks_key_arn = "arn:aws:kms:eu-west-2:222222222222:key/00000000-0000-0000-0000-000000000000"

# The cell bootstrap's cluster_access_role_arns.
admins = {
  deliverer = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-access-deliverer"
  operator  = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-access-operator"
}

# TEST-NET-3, placeholders: the hub root's nat_public_ips, each a /32.
endpoint_public_access_cidrs = ["203.0.113.10/32"]

# The hub root's door_endpoint_service_name, once door_host is set there.
# door_endpoint_service_name = "com.amazonaws.vpce.eu-west-2.vpce-svc-00000000000000000"

# The cell bootstrap's Bedrock user, which the gateway signs as.
bedrock_principal_arns = ["arn:aws:iam::222222222222:user/afk/afk-example-cell/afk-example-cell-bedrock"]

zot_ip = "172.20.200.21"
