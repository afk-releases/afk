#!/usr/bin/env bash
#
# The user's own command (AFK-639): puts one Claude account's credential, an
# Anthropic API key or a subscription's `claude setup-token` (AFK-1000),
# where a hub reads its Claude accounts, the Secret afk-hub-claude-accounts in
# namespace afk on the hub's cluster (its hub.env's context), as the file <slug>.token, which the chart
# mounts at /data/home/.afk/accounts (server.claudeAccountsSecret). The
# board's account row names that file, with the same provider. No session
# reads it.
#
#   deploy/hub/put-claude-account.sh <hub directory> <slug> [anthropic|subscription]
#       e.g. hub-fixture; anthropic unless named. A subscription's token is
#       the long-lived one `claude setup-token` prints, run in your own
#       terminal: never a /login sign-in, whose refreshes would reach a pod.
#
# afk-integration on a hub (AFK-1210) reads its fixture account from the
# Secret environment-secrets in its environment's namespace on the cell's
# cluster, which its virtual cluster sees at the same name: name both, e.g.
#   AFK_ACCOUNTS_NAMESPACE=<cell>-<product>-integration AFK_ACCOUNTS_SECRET=environment-secrets \
#     deploy/hub/put-claude-account.sh <hub directory> hub-fixture
#
# It asks for the key at a hidden prompt and pipes it to kubectl: never on a
# command line, never in shell history, never in a file. Run it again to
# replace the key; another slug adds an account beside those there. It needs
# the user's own sign-in to the hub's cluster.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> <slug> [anthropic|subscription]}" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
SLUG="${2:?usage: $0 <hub directory> <slug> [anthropic|subscription]}"
PROVIDER="${3:-anthropic}"
[[ "$PROVIDER" == anthropic || "$PROVIDER" == subscription ]] || { echo "The provider is anthropic or subscription." >&2; exit 1; }
[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || { echo "A slug is lowercase letters, digits and dashes." >&2; exit 1; }
CTX="$AFK_KUBE_CONTEXT"
NS="${AFK_ACCOUNTS_NAMESPACE:-afk}"
SECRET="${AFK_ACCOUNTS_SECRET:-afk-hub-claude-accounts}"

if [ "$PROVIDER" = subscription ]; then
  read -rsp "The setup-token for $SLUG (from claude setup-token): " KEY; echo >&2
  [[ "$KEY" =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]+$ ]] || { echo "That doesn't look like a setup-token (sk-ant-oat…)." >&2; exit 1; }
else
  read -rsp "Anthropic API key for $SLUG: " KEY; echo >&2
  [[ "$KEY" =~ ^sk-ant-[A-Za-z0-9_-]+$ ]] || { echo "That doesn't look like an Anthropic API key (sk-ant-…)." >&2; exit 1; }
fi

# The account's file, as afk reads one (readAccountSecret in
# src/lib/account-token.ts): an API key's is {"apiKey": "<key>"}, a
# subscription's is the token alone. Patched in, so other accounts' files in
# the Secret stay as they are.
if [ "$PROVIDER" = subscription ]; then
  FILE=$(printf '%s' "$KEY" | base64 | tr -d '\n')
else
  FILE=$(printf '{"apiKey":"%s"}' "$KEY" | base64 | tr -d '\n')
fi
unset KEY
if kubectl --context "$CTX" -n "$NS" get secret "$SECRET" >/dev/null 2>&1; then
  printf '{"data":{"%s.token":"%s"}}' "$SLUG" "$FILE" | kubectl --context "$CTX" -n "$NS" patch secret "$SECRET" --type merge --patch-file /dev/stdin >/dev/null
else
  printf 'apiVersion: v1\nkind: Secret\ntype: Opaque\nmetadata:\n  name: %s\n  namespace: %s\ndata:\n  %s.token: %s\n' "$SECRET" "$NS" "$SLUG" "$FILE" \
    | kubectl --context "$CTX" apply -f - >/dev/null
fi
unset FILE
echo "✓ Secret $NS/$SECRET holds $SLUG.token ($PROVIDER)"
