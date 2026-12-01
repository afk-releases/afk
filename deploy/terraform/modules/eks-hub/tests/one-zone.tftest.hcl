# Every pool of a hub, the always-on one and any trial cell's, puts its nodes
# in node_subnet_id alone, while the cluster and EFS's mount targets span
# every subnet (AFK-6127): afk-pg's, OpenBao's and Zot's disks are EBS
# volumes in one zone. Nothing is planned against AWS: the provider is
# mocked.

mock_provider "aws" {}

variables {
  cluster_name       = "afk-test"
  kubernetes_version = "1.36"
  vpc_id             = "vpc-test"
  subnet_ids         = ["subnet-a", "subnet-b", "subnet-c"]
  node_subnet_id     = "subnet-a"
  roles = {
    cluster            = "arn:aws:iam::111122223333:role/cluster"
    node               = "arn:aws:iam::111122223333:role/node"
    vpc_cni            = "arn:aws:iam::111122223333:role/vpc-cni"
    ebs_csi            = "arn:aws:iam::111122223333:role/ebs-csi"
    efs_csi            = "arn:aws:iam::111122223333:role/efs-csi"
    load_balancer      = "arn:aws:iam::111122223333:role/lb"
    cluster_autoscaler = "arn:aws:iam::111122223333:role/ca"
  }
  disks_key_arn = "arn:aws:kms:eu-west-2:111122223333:key/test"
  pools = {
    system   = { instance_types = ["r7g.xlarge"], max_nodes = 1 }
    celltest = { instance_types = ["m7g.xlarge"], max_nodes = 2, burst = true }
  }
  dns_zone_name  = "afk.example.com"
  hosted_zone_id = "Z0000000000000000000"
}

run "every_pool_in_one_subnet" {
  command = plan

  assert {
    condition     = module.cluster.node_group_subnets == { system = toset(["subnet-a"]), celltest = toset(["subnet-a"]) }
    error_message = "The always-on pool and a trial cell's pool put their nodes in node_subnet_id alone."
  }
  assert {
    condition     = module.cluster.cluster_subnets == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "The cluster itself spans every subnet."
  }
  assert {
    condition     = toset([for t in aws_efs_mount_target.home : t.subnet_id]) == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "EFS has a mount target in every subnet."
  }
}

run "a_subnet_of_the_hubs" {
  command = plan

  variables {
    node_subnet_id = "subnet-z"
  }

  expect_failures = [var.node_subnet_id]
}
