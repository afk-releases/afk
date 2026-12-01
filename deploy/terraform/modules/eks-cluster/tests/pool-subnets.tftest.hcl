# A pool's nodes go in the cluster's subnets unless the pool names its own
# (AFK-5552), so a hub's node groups plan as before while a cell's sit in one
# zone. Nothing is planned against AWS: the provider is mocked.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}

variables {
  cluster_name       = "afk-test"
  kubernetes_version = "1.36"
  subnet_ids         = ["subnet-a", "subnet-b", "subnet-c"]
  roles = {
    cluster            = "arn:aws:iam::111122223333:role/cluster"
    node               = "arn:aws:iam::111122223333:role/node"
    vpc_cni            = "arn:aws:iam::111122223333:role/vpc-cni"
    ebs_csi            = "arn:aws:iam::111122223333:role/ebs-csi"
    load_balancer      = "arn:aws:iam::111122223333:role/lb"
    cluster_autoscaler = "arn:aws:iam::111122223333:role/ca"
  }
  secrets_key_arn = "arn:aws:kms:eu-west-2:111122223333:key/test"
  pools = {
    system = { instance_types = ["m7g.large"], max_nodes = 1 }
    cell   = { instance_types = ["m7g.xlarge"], max_nodes = 2, burst = true }
  }
}

run "the_clusters_by_default" {
  command = plan

  assert {
    condition     = aws_eks_node_group.always_on["system"].subnet_ids == toset(["subnet-a", "subnet-b", "subnet-c"]) && aws_eks_node_group.burst["cell"].subnet_ids == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "A pool that names no subnets spans the cluster's."
  }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].subnet_ids == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "The control plane spans every subnet."
  }
}

run "a_pools_own" {
  command = plan

  variables {
    pools = {
      system = { instance_types = ["m7g.large"], max_nodes = 1, subnet_ids = ["subnet-a"] }
      cell   = { instance_types = ["m7g.xlarge"], max_nodes = 2, burst = true, subnet_ids = ["subnet-a"] }
      spare  = { instance_types = ["m7g.xlarge"], max_nodes = 1, burst = true }
    }
  }

  assert {
    condition     = aws_eks_node_group.always_on["system"].subnet_ids == toset(["subnet-a"]) && aws_eks_node_group.burst["cell"].subnet_ids == toset(["subnet-a"])
    error_message = "A pool that names its subnets puts its nodes only there."
  }
  assert {
    condition     = aws_eks_node_group.burst["spare"].subnet_ids == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "A pool beside them that names none still spans the cluster's."
  }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].subnet_ids == toset(["subnet-a", "subnet-b", "subnet-c"])
    error_message = "The control plane keeps every subnet."
  }
}

run "no_empty_list" {
  command = plan

  variables {
    pools = {
      system = { instance_types = ["m7g.large"], max_nodes = 1, subnet_ids = [] }
    }
  }

  expect_failures = [var.pools]
}
