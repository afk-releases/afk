terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.70"
      # aws.zone writes the cell's records in the hub's zone, which may be in
      # the hub's account.
      configuration_aliases = [aws.zone]
    }
  }
}
