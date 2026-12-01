#!/usr/bin/env bash
#
# One identity's kubeconfig for an installation's own sessions (AFK-1933): a
# context per cluster, each named as your own context is and signed in as
# that cluster's `afk-session-<identity>`, which a cell's fence makes where
# its values turn `sessionsKube` on (chart/templates/sessions-kube.yaml).
#
#   deploy/cell/sessions-kubeconfig.sh <out file> <identity> <context>...
#   deploy/cell/sessions-kubeconfig.sh ~/afk-do.kubeconfig do acme-hub acme-cell
#
# Run it as a person, signed in to each context. It writes the file at mode
# 600 and prints only the contexts it wrote, never a token. Paste the file on
# Settings › Credentials as the product's KUBECONFIG for the identity's job,
# then delete it. The file names no CA: in a cell, the egress gateway ends the
# API's TLS and puts the token in (ADR 0072), so a session verifies the
# gateway's certificate through its pod's bundle, and its own copy holds a
# placeholder where each token was. Its users are in the order the contexts
# are given, which the egress entries' bindings name: the first context's
# token is `users.0.user.token`, on that cluster's API host. It names no
# current context either, so a kubectl that names none reaches nothing, as on
# the Mac (AFK-1084). A product's explorations (AFK-4348) are identity
# `explore-<product>`, pasted as that product's KUBECONFIG for the explore
# job, with its contexts in the order the product's egress entries name.
set -euo pipefail

[ $# -ge 3 ] || { sed -n '8,9p' "$0" | sed 's/^# *//' >&2; exit 2; }
OUT=$1 IDENTITY=$2; shift 2
NS=${SESSIONS_KUBE_NAMESPACE:-afk-sessions-kube}
SA="afk-session-$IDENTITY"

clusters="" users="" contexts=""
for CTX in "$@"; do
  cluster=$(kubectl config view -o jsonpath="{.contexts[?(@.name==\"$CTX\")].context.cluster}")
  [ -n "$cluster" ] || { echo "no context $CTX in your kubeconfig" >&2; exit 1; }
  server=$(kubectl config view -o jsonpath="{.clusters[?(@.name==\"$cluster\")].cluster.server}")
  token=$(kubectl --context "$CTX" -n "$NS" get secret "$SA-token" -o jsonpath='{.data.token}' | base64 -d)
  [ -n "$token" ] || { echo "$CTX has no token for $SA yet: is sessionsKube on in a cell's values there, and delivered?" >&2; exit 1; }
  clusters+="  - name: $CTX
    cluster:
      server: $server
"
  users+="  - name: $CTX
    user:
      token: $token
"
  contexts+="  - name: $CTX
    context:
      cluster: $CTX
      user: $CTX
"
done

umask 077
printf 'apiVersion: v1\nkind: Config\nclusters:\n%susers:\n%scontexts:\n%s' "$clusters" "$users" "$contexts" > "$OUT"
chmod 600 "$OUT"
echo "✓ $OUT: $SA on $*"
