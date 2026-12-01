# Step ① (AFK-2148): Bedrock's runtime through the VPC, by private DNS, open
# on 443 to the cluster alone, and admitting only the named roles' invoke
# actions on the named models. Nothing is planned against AWS: the provider
# is mocked.

mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
}

variables {
  name                     = "afk-test"
  vpc_id                   = "vpc-test"
  subnet_ids               = ["subnet-e1", "subnet-e2", "subnet-e3"]
  client_security_group_id = "sg-cluster"
  principal_arns           = ["arn:aws:iam::444455556666:role/gateway"]
}

run "admits_the_named_roles_alone" {
  command = apply

  assert {
    condition = (
      aws_vpc_endpoint.this.service_name == "com.amazonaws.eu-west-2.bedrock-runtime" &&
      aws_vpc_endpoint.this.vpc_endpoint_type == "Interface" &&
      aws_vpc_endpoint.this.private_dns_enabled
    )
    error_message = "The endpoint is Bedrock's runtime in the VPC's own Region, answering Bedrock's name by private DNS."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.this.referenced_security_group_id == "sg-cluster" && aws_vpc_security_group_ingress_rule.this.from_port == 443 && aws_vpc_security_group_ingress_rule.this.to_port == 443
    error_message = "Only the cluster reaches the endpoint, on 443."
  }
  assert {
    condition = jsondecode(aws_vpc_endpoint.this.policy).Statement == [{
      Sid       = "InvokeNamedRoles"
      Effect    = "Allow"
      Principal = "*"
      Action    = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      Resource  = ["arn:aws:bedrock:*::foundation-model/anthropic.*", "arn:aws:bedrock:*:*:inference-profile/*anthropic.*"]
      Condition = { ArnEquals = { "aws:PrincipalArn" = ["arn:aws:iam::444455556666:role/gateway"] } }
    }]
    error_message = "The endpoint's policy allows only the invoke actions, on the models named, to the roles named."
  }
}

run "no_role_refused" {
  command = plan

  variables {
    principal_arns = []
  }

  expect_failures = [var.principal_arns]
}
