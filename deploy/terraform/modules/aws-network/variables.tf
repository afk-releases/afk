variable "name" {
  description = "Names the VPC and everything in it."
  type        = string
}

variable "cidr" {
  description = "The VPC's range. Each Availability Zone gets a /19 of private space from its lower half and a /24 public from its upper half."
  type        = string
  default     = "10.40.0.0/16"
}

variable "endpoints_cidr" {
  description = "A /24 inside the VPC's range that holds only its interface endpoints, a /26 to each zone. Null: the /24 at 192 in the range's third octet's place (10.40.192.0/24 in 10.40.0.0/16), outside the private and public subnets."
  type        = string
  default     = null

  validation {
    condition     = var.endpoints_cidr == null || can(regex("/24$", var.endpoints_cidr))
    error_message = "endpoints_cidr is a /24."
  }
}

variable "availability_zones" {
  description = "Three Availability Zones in the provider's Region, by name."
  type        = list(string)

  validation {
    condition     = length(var.availability_zones) == 3
    error_message = "The sample's network spans three Availability Zones."
  }
}

variable "nat_per_zone" {
  description = "A NAT gateway in each zone rather than one for all three: no single zone's outage cuts egress, at three times the hourly cost."
  type        = bool
  default     = false
}

variable "cluster_names" {
  description = "The EKS clusters whose load balancers may use these subnets."
  type        = list(string)
  default     = []
}

variable "tags" {
  type    = map(string)
  default = {}
}
