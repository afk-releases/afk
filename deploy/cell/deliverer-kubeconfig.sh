#!/usr/bin/env bash
#
# The kubeconfig a cell's fence delivery acts with (AFK-3584): the token of
# its cluster's deliverer, afk-deliver-cell (deliverer.yaml), for every fence
# target of a cell in that cluster.
#
#   deploy/cell/deliverer-kubeconfig.sh <cell directory>
#
# A bare name means cells/<name>, as install.sh takes it. Run by the person
# who holds the board's delivery secrets, in their own terminal and as their
# own login, once the deliverer is in the cell's cluster. It prints the
# kubeconfig and nothing else: paste it as the target's delivery secret on
# Settings, never anywhere a session reads. Its one context is cell.env's
# CELL_KUBE_CONTEXT, on the cluster's own API server as that context names
# it, so install.sh's own `--context` finds it. Where the cell's hub is in
# the same cluster (HUB_KUBE_CONTEXT the same), the one context reaches both.
# Not for a cell in a hub's cluster whose board mints its deliverers' tokens
# (hub.env's AFK_DELIVERERS_MINTED, AFK-2443): its target names
# minted:afk-deliver-cell/afk-deliver-cell, and nothing is pasted.
set -euo pipefail

CELL="${1:?usage: $0 <cell directory>}"
case "$CELL" in */*) ;; *) [ -d "$CELL" ] || CELL="cells/$CELL" ;; esac
CELL="$(cd "$CELL" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
CTX="$CELL_KUBE_CONTEXT"
NS=afk-deliver-cell
SA=afk-deliver-cell
SECRET="$SA-token"
CLUSTER=$(kubectl config view -o jsonpath="{.contexts[?(@.name==\"$CTX\")].context.cluster}")
SERVER=$(kubectl config view -o jsonpath="{.clusters[?(@.name==\"$CLUSTER\")].cluster.server}")
[ -n "$SERVER" ] || { echo "no context $CTX in this kubeconfig" >&2; exit 1; }
CA=$(kubectl --context "$CTX" -n "$NS" get secret "$SECRET" -o jsonpath='{.data.ca\.crt}' || true)
TOKEN=$(kubectl --context "$CTX" -n "$NS" get secret "$SECRET" -o jsonpath='{.data.token}' | base64 -d || true)
[ -n "$CA" ] && [ -n "$TOKEN" ] || { echo "$NS/$SECRET holds no token yet; where the board mints $SA's tokens (AFK-2443) there is none, and nothing to paste" >&2; exit 1; }
cat <<YAML
apiVersion: v1
kind: Config
clusters:
  - name: $CTX
    cluster:
      server: $SERVER
      certificate-authority-data: $CA
users:
  - name: $SA
    user:
      token: $TOKEN
contexts:
  - name: $CTX
    context:
      cluster: $CTX
      user: $SA
current-context: $CTX
YAML
