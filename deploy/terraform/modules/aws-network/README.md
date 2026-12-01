# aws-network: the part an enterprise replaces

This module is for afk's AWS sample (`examples/aws/`) and its
rehearsal, so that they run in an empty account. **An enterprise replaces it
with its own network.** `eks-hub` and `eks-cell` take a VPC id and subnet ids,
and never make a network of their own.

What it makes: a VPC, private subnets in three Availability Zones for the
clusters and their nodes, public subnets only for NAT and internet-facing load
balancers, an endpoints subnet in each zone inside one /24
(`endpoints_cidr`) for a closed network's interface endpoints, and one NAT
gateway (`nat_per_zone` makes one in each zone). The default security group
allows nothing.

What your own network needs to give afk instead:

- Private subnets in at least two Availability Zones, with room for a pod IP
  per pod: the VPC CNI gives pods addresses from the subnet.
  Each cluster spans them, and `eks-hub` and `eks-cell` put every node in
  the one their `node_subnet_id` names, since afk's disks are EBS volumes in
  one zone.
- Egress from those subnets to what the cells' gateway allows: GitHub, the
  model provider, package registries. The address it leaves from goes on any
  allow-list the far side keeps.
- The tags the AWS Load Balancer Controller finds subnets by:
  `kubernetes.io/role/internal-elb` on private subnets, and
  `kubernetes.io/role/elb` on public ones if the hub's door faces the
  internet.
- For a closed network (step ①): a /24 of the VPC that holds only its
  interface endpoints, with a subnet of it in each zone the clusters use.
  Pass those subnets to `eks-hub` and `eks-cell`, and the /24 to the cell's
  values as `network.endpointCidrs`, so the cell's gateway reaches the
  endpoints and nothing else of the VPC.
