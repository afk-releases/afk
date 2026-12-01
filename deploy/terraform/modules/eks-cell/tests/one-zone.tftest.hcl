# Every pool of a cell, the always-on one, the cell's own and any burst
# pool, puts its nodes in node_subnet_id alone, while the cluster spans every
# subnet (AFK-5552): the cell's disks are EBS volumes in one zone. Nothing is
# planned against AWS: both providers are mocked.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}

mock_provider "aws" {
  alias = "zone"
}

variables {
  name               = "test"
  cluster_name       = "afk-test-cell"
  kubernetes_version = "1.36"
  subnet_ids         = ["subnet-a", "subnet-b", "subnet-c"]
  node_subnet_id     = "subnet-a"
  roles = {
    cluster            = "arn:aws:iam::111122223333:role/cluster"
    node               = "arn:aws:iam::111122223333:role/node"
    vpc_cni            = "arn:aws:iam::111122223333:role/vpc-cni"
    ebs_csi            = "arn:aws:iam::111122223333:role/ebs-csi"
    load_balancer      = "arn:aws:iam::111122223333:role/lb"
    cluster_autoscaler = "arn:aws:iam::111122223333:role/ca"
  }
  disks_key_arn = "arn:aws:kms:eu-west-2:111122223333:key/test"
  always_on     = { instance_types = ["m7g.large"] }
  cell_pool     = { instance_types = ["m7g.xlarge"], max_nodes = 2 }
  burst         = { gpu = { instance_types = ["g5g.xlarge"], max_nodes = 1 } }
  zone          = { id = "Z0000000000000000000", name = "afk.example.com" }
  zot_ip        = "10.41.200.11"
}

run "every_pool_in_one_subnet" {
  command = plan

  assert {
    condition     = module.cluster.node_group_subnets == { system = toset(["subnet-a"]), celltest = toset(["subnet-a"]), gpu = toset(["subnet-a"]) }
    error_message = "The always-on pool, the cell's own and each burst pool put their nodes in node_subnet_id alone."
  }
  assert {
    condition     = module.cluster.cluster_subnets == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "The cluster itself spans every subnet."
  }
}

run "a_subnet_of_the_cells" {
  command = plan

  variables {
    node_subnet_id = "subnet-z"
  }

  expect_failures = [var.node_subnet_id]
}
