# A one-account trial (AFK-2144): the example cell runs in the hub's own
# cluster, on a pool of its own from zero, and ../cell is never applied.
# Plan with both files: -var-file=terraform.tfvars -var-file=trial.tfvars.
# The hub bootstrap is the only one, and its cell_terraform_role_arn empty.

cell_pools = {
  example = { instance_types = ["m7g.xlarge"], max_nodes = 1 }
}

# Zot's fixed ClusterIP in the cell's values.
cells = {
  example = { zot_ip = "172.20.200.21" }
}

# The trial's cell is in this cluster and reaches the door's pods directly,
# so no account connects to the door's endpoint service.
cell_account_ids = []
