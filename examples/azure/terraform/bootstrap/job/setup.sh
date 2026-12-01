#!/usr/bin/env bash
#
# Makes the bootstrap job's two places on the hub's cluster (AFK-7277):
#
# - afk-bootstrap, where hub-bootstrap's Jobs run as service account
#   `terraform`, annotated with the deployment identity's client id, which is
#   federated to that account alone. Its Role here lets it write a saved plan
#   (create Secrets) and nothing else. afk's deliverer gets its own Role here
#   from the cluster base, since hub.env names afk-bootstrap in
#   AFK_TERRAFORM_JOB_NAMESPACES: only it starts Jobs, so only it makes pods.
# - afk-bootstrap-state, holding Terraform's state and its lock and nothing
#   else. Its one Role, Secrets and Leases, is bound to afk-bootstrap's
#   `terraform` alone: hub.env names it only in
#   AFK_TERRAFORM_STATE_NAMESPACES, where the cluster base checks that no
#   deliverer or hub server reaches it (AFK-7826), never in
#   AFK_TERRAFORM_JOB_NAMESPACES, so no deliverer, session or hub server
#   holds a right there.
#
# Both deny all ingress.
#
#   terraform/bootstrap/job/setup.sh <afk-bootstrap's client id>
#
# Run it as a person, with the cluster's admin context, from a commit on main.
set -euo pipefail

CLIENT_ID="${1:?usage: $0 <the client id of afk-bootstrap, output deployment_identity_client_id of bootstrap-tenant>}"
CTX="${AFK_KUBE_CONTEXT:-afk-example}"
NS=afk-bootstrap
STATE=afk-bootstrap-state

. "$(dirname "$0")/setup-rbac.sh"
kubectl --context "$CTX" apply -f - <<YAML
apiVersion: v1
kind: Namespace
metadata:
  name: $NS
  # As afk's cluster-base labels it (its terraform-deliverer-role.yaml), so
  # neither apply undoes the other: no Job here runs as root or privileged.
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: v1
kind: Namespace
metadata:
  name: $STATE
  # Nothing runs here at all.
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: terraform
  namespace: $NS
  annotations:
    azure.workload.identity/client-id: "$CLIENT_ID"
automountServiceAccountToken: false
---
$(bootstrap_rbac "$NS" "$STATE")
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: $NS
spec:
  podSelector: {}
  policyTypes: [Ingress]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: $STATE
spec:
  podSelector: {}
  policyTypes: [Ingress]
YAML
