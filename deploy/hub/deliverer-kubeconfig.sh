#!/usr/bin/env bash
#
# The kubeconfig a hub's own delivery acts with (AFK-1932): its deliverer's
# token, for the `hub` target (the hub chart's templates/deliverer.yaml), the
# `hub-bundle` target (deploy/cluster-base/deliverer.yaml), or the hub's
# terraform-job targets (deploy/cluster-base/terraform-deliverer.yaml,
# AFK-1938), which share one; or, on a staging cluster, the minter of the
# staging reader's tokens (deploy/cluster-base/staging-reader.yaml,
# AFK-7223), pasted as the client's delivery secret afk-stg-reader; or the
# soak's restarter there (deploy/cluster-base/staging-restarter.yaml,
# AFK-5517), pasted as the client's delivery secret stg-hub-restarter.
#
#   deploy/hub/deliverer-kubeconfig.sh <hub directory> hub|bundle|terraform|stg-reader|stg-restarter
#
# Only for a cluster whose deliverers keep a token Secret: one the hub's own
# board delivers to mints its deliverers' tokens instead (AFK-2443, hub.env's
# AFK_DELIVERERS_MINTED and the hub chart's deliverer.minted), and its
# targets name minted:<namespace>/<deliverer>, with nothing pasted.
#
# Run by the person who holds the board's delivery secrets, in their own
# terminal and as their own login, once the delivery that makes the deliverer
# has run. It prints the kubeconfig and nothing else: paste it as the
# target's delivery secret on Settings, never anywhere a session reads. Its
# one context is hub.env's AFK_KUBE_CONTEXT, so the install scripts' own
# `--context` finds it, on the cluster's own API server, as that context
# names it.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> hub|bundle|terraform|stg-reader|stg-restarter}" && pwd)"
WHICH="${2:?usage: $0 <hub directory> hub|bundle|terraform|stg-reader|stg-restarter}"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
case "$WHICH" in
  hub) NS=$(helm --kube-context "$CTX" get values afk-hub -n afk -a -o json | python3 -I -c 'import json,sys; print((json.load(sys.stdin).get("deliverer") or {}).get("namespace") or "")') ;;
  bundle) NS=afk-deliver-bundle ;;
  terraform) NS=afk-deliver-terraform ;;
  stg-reader) NS=afk-stg-reader ;;
  stg-restarter) NS=afk-stg-restarter ;;
  *) echo "hub, bundle, terraform, stg-reader or stg-restarter, not $WHICH" >&2; exit 2 ;;
esac
[ -n "$NS" ] || { echo "the hub's release names no deliverer.namespace: deliver the hub chart with one first" >&2; exit 1; }
SA="afk-deliver-$WHICH"
[ "$WHICH" = stg-reader ] && SA=afk-stg-reader-minter
[ "$WHICH" = stg-restarter ] && SA=afk-stg-restarter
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
