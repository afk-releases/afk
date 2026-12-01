#!/usr/bin/env bash
#
# Makes the hub root's job its place on the hub's cluster: afk-terraform,
# where hub-infra's Jobs run as service account `terraform`, annotated with
# the client id of the bootstrap's afk-terraform identity, which is federated
# to that account alone (the hub-bootstrap module's terraform_service_account).
# afk's deliverer gets its own Role here from the cluster base, since hub.env
# names afk-terraform in AFK_TERRAFORM_JOB_NAMESPACES, and the hub chart
# (terraformJob.namespace) gives the job its Role on its saved plans. The
# hub root's state is in Azure storage, so there is no state namespace.
#
# It denies all ingress.
#
#   terraform/job/setup.sh <afk-terraform's client id>
#
# Run it as a person, with the cluster's admin context, from a commit on
# main, after the cluster base (README.md, Apply, step 5) and before the
# first hub-infra delivery.
set -euo pipefail

CLIENT_ID="${1:?usage: $0 <the client id of afk-terraform, output terraform_identity_client_id of terraform/bootstrap>}"
CTX="${AFK_KUBE_CONTEXT:-afk-example}"
NS=afk-terraform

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
kind: ServiceAccount
metadata:
  name: terraform
  namespace: $NS
  annotations:
    azure.workload.identity/client-id: "$CLIENT_ID"
automountServiceAccountToken: false
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: $NS
spec:
  podSelector: {}
  policyTypes: [Ingress]
YAML
