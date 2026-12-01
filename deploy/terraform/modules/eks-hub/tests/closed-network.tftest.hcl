# Step ① (AFK-2148): the hub fronts its internal door with an endpoint service
# only the cells' accounts may connect to, finding the Load Balancer
# Controller's NLB by the name its hostname begins with; a Bedrock endpoint of
# its own for Check; and a bastion with no way in. None of it unless asked
# for. Nothing is planned against AWS: the provider is mocked.

mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
  mock_data "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-2:111122223333:loadbalancer/net/k8s-envoygat-envoyafk-0123456789/0123456789abcdef" }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { insecure_value = "ami-0123456789abcdef0" }
  }
}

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
  disks_key_arn  = "arn:aws:kms:eu-west-2:111122223333:key/test"
  pools          = { system = { instance_types = ["r7g.xlarge"], max_nodes = 1 } }
  dns_zone_name  = "afk.example.com"
  hosted_zone_id = "Z0000000000000000000"
  door = {
    host      = "k8s-envoygat-envoyafk-0123456789-0123456789abcdef.elb.eu-west-2.amazonaws.com"
    hostnames = ["hub.afk.example.com", "machines.afk.example.com", "join.afk.example.com"]
  }
}

run "open_by_default" {
  command = plan

  assert {
    condition     = length(aws_vpc_endpoint_service.door) == 0 && length(data.aws_lb.door) == 0 && length(module.bedrock) == 0 && length(aws_instance.bastion) == 0
    error_message = "A hub that asks for no closed network gets no endpoint service, Bedrock endpoint or bastion."
  }
}

run "closed" {
  command = plan

  variables {
    door_principals = ["arn:aws:iam::444455556666:root"]
    bedrock_endpoint = {
      subnet_ids     = ["subnet-e1", "subnet-e2", "subnet-e3"]
      principal_arns = ["arn:aws:iam::777788889999:role/gateway"]
    }
    bastion = { subnet_id = "subnet-a", instance_profile = "afk-test-bastion" }
  }

  assert {
    condition     = data.aws_lb.door[0].name == "k8s-envoygat-envoyafk-0123456789"
    error_message = "The door's NLB is found by the name its hostname begins with."
  }
  assert {
    condition = (
      aws_vpc_endpoint_service.door[0].allowed_principals == toset(["arn:aws:iam::444455556666:root"]) &&
      !aws_vpc_endpoint_service.door[0].acceptance_required &&
      aws_vpc_endpoint_service.door[0].network_load_balancer_arns == toset([data.aws_lb.door[0].arn])
    )
    error_message = "The endpoint service fronts the door's NLB, for the cells' accounts alone, with no acceptance step."
  }
  assert {
    condition     = length(module.bedrock) == 1
    error_message = "The hub has a Bedrock endpoint of its own, for Check."
  }
  assert {
    condition = (
      aws_instance.bastion[0].instance_type == "t4g.nano" &&
      aws_instance.bastion[0].iam_instance_profile == "afk-test-bastion" &&
      aws_instance.bastion[0].metadata_options[0].http_tokens == "required" &&
      length(aws_vpc_security_group_egress_rule.bastion) == 1
    )
    error_message = "The bastion is a t4g.nano as the bootstrap's profile, IMDSv2 only, with only an egress rule."
  }
}

# An internal NLB's hostname carries `internal-` before its name.
run "internal_door" {
  command = plan

  variables {
    door = {
      host      = "internal-k8s-envoygat-envoyafk-0123456789-0123456789abcdef.elb.eu-west-2.amazonaws.com"
      hostnames = ["hub.afk.example.com"]
    }
    door_principals = ["arn:aws:iam::444455556666:root"]
  }

  assert {
    condition     = data.aws_lb.door[0].name == "k8s-envoygat-envoyafk-0123456789"
    error_message = "An internal NLB is found by its name, without the `internal-` its hostname begins with."
  }
}
