subscription_id = "00000000-0000-0000-0000-000000000000"

# The front door's public IP, which its gateway's load balancer takes on the
# afk-hub chart's first install, and Zot's fixed ClusterIP (hub/values.yaml).
door_ip        = null
zot_cluster_ip = "10.0.200.10"

# The cells in this cluster (cells.tf).
cells = {
  example = { vm_size = "Standard_D4ps_v6", max_nodes = 1, zot_ip = "10.0.200.11" }
}
