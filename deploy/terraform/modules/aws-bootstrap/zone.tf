# The installation's public zone, where hosted_zone says so: made here, not in
# the hub's root, so it outlives the cluster and its parent delegates it once
# (AFK-2146). The root's eks-hub takes its id. A person deletes it with the
# bootstrap, once its records are gone.

resource "aws_route53_zone" "this" {
  count = var.hosted_zone ? 1 : 0
  name  = var.dns_zone_name
  tags  = var.tags
}
