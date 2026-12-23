# The node fence (AFK-5552) goes on every pool's launch template where
# node_fence is on, as the MIME user data a managed node group merges with
# its own, and on none where it's off. What it loads is read from the
# decoded user data: the unit the kubelet requires, and rules that drop what
# a pod's veth sends to any of the node's own addresses but the Pod Identity
# agent, and what it forwards to instance metadata or to a kubelet's or
# kube-proxy's port anywhere (AFK-14910). Nothing is planned against AWS: the provider is mocked.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}

variables {
  cluster_name       = "afk-test"
  kubernetes_version = "1.36"
  subnet_ids         = ["subnet-a", "subnet-b"]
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

run "off_by_default" {
  command = plan

  assert {
    condition     = alltrue([for t in aws_launch_template.pool : t.user_data == null])
    error_message = "A cluster that doesn't ask for the node fence gets no user data."
  }
}

run "on_every_pool" {
  command = plan

  variables {
    node_fence = true
  }

  assert {
    condition     = alltrue([for t in aws_launch_template.pool : t.user_data != null])
    error_message = "Every pool's launch template carries the node fence."
  }
  assert {
    condition     = startswith(base64decode(aws_launch_template.pool["cell"].user_data), "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"//\"")
    error_message = "The user data is MIME multipart, the form a managed node group merges with its own."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "Content-Type: text/x-shellscript")
    error_message = "The fence is a shell script part."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "RequiredBy=kubelet.service") && strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "Before=kubelet.service")
    error_message = "The kubelet requires the fence's unit and starts after it, so a node whose rules don't load runs no pod."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "iifname \"eni*\" jump from_pods") && strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "iifname \"vlan*\" jump from_pods")
    error_message = "What comes in from a pod's veth, eni* or vlan*, goes through the fence."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "fib daddr type local counter drop")
    error_message = "Anything else for one of the node's own addresses is dropped."
  }
  assert {
    condition     = length(regexall("dport [0-9]+ accept", base64decode(aws_launch_template.pool["cell"].user_data))) == 2 && strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "ip daddr 169.254.170.23 tcp dport 80 accept") && strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "ip6 daddr fd00:ec2::23 tcp dport 80 accept")
    error_message = "The Pod Identity agent, on IPv4 and IPv6, is all a pod reaches on its node."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "type filter hook forward priority filter - 10; policy accept;\n    iifname \"eni*\" jump past_pods\n    iifname \"vlan*\" jump past_pods")
    error_message = "What a pod's veth, eni* or vlan*, forwards off its node goes through the fence too (AFK-14910)."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "ip daddr 169.254.169.254 counter drop") && strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "ip6 daddr fd00:ec2::254 counter drop")
    error_message = "Instance metadata, on IPv4 and IPv6, is dropped from a pod's first packet, before its policy attaches (AFK-14910)."
  }
  assert {
    condition     = strcontains(base64decode(aws_launch_template.pool["cell"].user_data), "tcp dport { 10250, 10256 } counter drop")
    error_message = "Every node's kubelet and kube-proxy health ports are dropped from a pod's first packet, at any address (AFK-14910)."
  }
}
