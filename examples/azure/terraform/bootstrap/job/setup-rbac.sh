# The bootstrap job's rights (AFK-7277), apart from setup.sh so
# .afk/guardrails.yaml holds them alone (AFK-10812): its saved plans in its
# own namespace, and Terraform's state and lock in the state namespace, both
# to its `terraform` account alone. setup.sh sources this and applies what
# bootstrap_rbac prints, between the account and the NetworkPolicies.
#
#   bootstrap_rbac <the job's namespace> <the state's namespace>
bootstrap_rbac() {
  local ns=$1 state=$2
  cat <<YAML
# Its saved plans: the save Job writes one, which the apply mounts and afk's
# deliverer deletes once applied.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: terraform-saved-plans
  namespace: $ns
rules:
  - apiGroups: [""]
    resources: [secrets]
    verbs: [create]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: terraform-saved-plans
  namespace: $ns
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: terraform-saved-plans }
subjects:
  - { kind: ServiceAccount, name: terraform, namespace: $ns }
---
# The state (Terraform's kubernetes backend) and its lock, read and written by
# the job alone.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: terraform-state
  namespace: $state
rules:
  - apiGroups: [""]
    resources: [secrets]
    verbs: [get, list, watch, create, update, patch, delete]
  - apiGroups: [coordination.k8s.io]
    resources: [leases]
    verbs: [get, list, watch, create, update, patch, delete]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: terraform-state
  namespace: $state
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: terraform-state }
subjects:
  - { kind: ServiceAccount, name: terraform, namespace: $ns }
YAML
}
