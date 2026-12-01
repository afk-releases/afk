variable "name" {
  description = "Names the endpoint and its security group."
  type        = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  description = "Where the endpoint's interfaces go: the VPC's endpoints subnets (aws-network's endpoint_subnet_ids), whose range a cell's network.endpointCidrs admits."
  type        = list(string)
}

variable "client_security_group_id" {
  description = "Who may reach the endpoint on 443: the cluster's security group, on its nodes and so its pods."
  type        = string
}

variable "principal_arns" {
  description = "The roles whose calls the endpoint admits: the role the gateway signs as (③'s Roles Anywhere role, or the keyless role), and any other a Check signs as."
  type        = list(string)

  validation {
    condition     = length(var.principal_arns) > 0
    error_message = "An endpoint that admits no role admits nothing: name the gateway's."
  }
}

variable "models" {
  description = "What the admitted roles may invoke through the endpoint: the inference profiles and foundation models the installation's Bedrock accounts map, by ARN. Anthropic's by default."
  type        = list(string)
  default = [
    "arn:aws:bedrock:*::foundation-model/anthropic.*",
    "arn:aws:bedrock:*:*:inference-profile/*anthropic.*",
  ]
}

variable "tags" {
  type    = map(string)
  default = {}
}
