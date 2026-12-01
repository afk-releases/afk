# Step ① (AFK-2148): the cell reaches its hub's door through PrivateLink,
# each door name it dials answered in its own VPC by a private zone of its
# own, and Bedrock through an endpoint of its own; none of it where neither
# is asked for. Nothing is planned against AWS: both providers are mocked.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
}

mock_provider "aws" {
  alias = "zone"
}

variables {
  name               = "test"
  cluster_name       = "afk-test-cell"
  kubernetes_version = "1.36"
  vpc_id             = "vpc-test"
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
  zone          = { id = "Z0000000000000000000", name = "afk.example.com" }
  zot_ip        = "10.41.200.11"
}

run "open_by_default" {
  command = plan

  assert {
    condition     = length(aws_vpc_endpoint.door) == 0 && length(aws_route53_zone.door) == 0 && length(module.bedrock) == 0
    error_message = "A cell that asks for no closed network gets no endpoint and no private zone."
  }
}

run "closed" {
  command = plan

  variables {
    door_endpoint = {
      service_name = "com.amazonaws.vpce.eu-west-2.vpce-svc-0123456789abcdef0"
      subnet_ids   = ["subnet-e1", "subnet-e2", "subnet-e3"]
      hostnames    = ["machines.afk.example.com", "join.afk.example.com"]
    }
    bedrock_endpoint = {
      subnet_ids     = ["subnet-e1", "subnet-e2", "subnet-e3"]
      principal_arns = ["arn:aws:iam::444455556666:role/gateway"]
    }
  }

  assert {
    condition     = aws_vpc_endpoint.door[0].service_name == "com.amazonaws.vpce.eu-west-2.vpce-svc-0123456789abcdef0" && toset(aws_vpc_endpoint.door[0].subnet_ids) == toset(["subnet-e1", "subnet-e2", "subnet-e3"])
    error_message = "The door's endpoint connects to the hub's endpoint service from the endpoints subnets."
  }
  assert {
    condition = (
      toset(keys(aws_route53_zone.door)) == toset(["machines.afk.example.com", "join.afk.example.com"]) &&
      alltrue([for z in aws_route53_zone.door : length(z.vpc) == 1 && one(z.vpc).vpc_id == "vpc-test"]) &&
      alltrue([for k, r in aws_route53_record.door : r.name == k && r.type == "A"])
    )
    error_message = "Each door name the agent dials is a private zone of its own in the cell's VPC, answered at its apex by the endpoint."
  }
  assert {
    condition     = length(module.bedrock) == 1
    error_message = "The cell has a Bedrock endpoint of its own."
  }
}

run "endpoints_need_the_vpc" {
  command = plan

  variables {
    vpc_id = null
    bedrock_endpoint = {
      subnet_ids     = ["subnet-e1"]
      principal_arns = ["arn:aws:iam::444455556666:role/gateway"]
    }
  }

  expect_failures = [var.bedrock_endpoint]
}
