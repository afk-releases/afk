#!/usr/bin/env bash
#
# Proves an AFK's hub's front door from outside (AFK-810), as anyone on the
# internet sees it:
#
#   deploy/hub/check.sh <hub directory>
#
# - the board sends a request with no identity to the identity provider, and
#   a forged identity header changes nothing; GET /api/version alone is the
#   hub's own answer with no sign-in (AFK-2141);
# - the machines hostname refuses a TLS connection with no client
#   certificate; with one the hub's CA signed but no afk token, afk refuses
#   it. The certificate is signed from a CSR made here, so its key never
#   leaves this machine and no Secret is read;
# - the designs hostname answers a bare request with the design origin's own
#   404, and refuses anything but GET and HEAD;
# - a scan of every TCP port on the door's IP, from this Mac (scan.py, never
#   inside Colima), finds 443 alone, and on Azure the door's load balancer
#   has a rule for 443 and nothing else.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>, an installation hub/ holding hub.env and its values}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
host() { sed -n "/^  $1: /{s/^  $1: \(.*\)$/\1/p;q;}" "$INST/$AFK_HUB_VALUES"; }
BOARD=$(host board); MACHINES=$(host machines); DESIGNS=$(host designs)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"; kubectl --context "$CTX" -n afk delete certificaterequest afk-hub-check --ignore-not-found >/dev/null' EXIT
fail=0
ok() { echo "✓ $*"; }
bad() { echo "✗ $*"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "https://$BOARD/")
case "$code" in 302\ https://login.microsoftonline.com/*) ok "board: no identity is sent to sign in" ;; *) bad "board: $code" ;; esac
code=$(curl -s -o /dev/null -w '%{http_code}' -H "x-afk-door: people" -H "x-afk-door-person: someone@example.com" -H "x-afk-id-token: not.a.token" "https://$BOARD/api/status")
[ "$code" = 302 ] && ok "board: a forged identity header is sent to sign in too" || bad "board, forged header: $code"
code=$(curl -s -o "$TMP/body" -w '%{http_code}' "https://$BOARD/api/version")
[ "$code" = 200 ] && grep -q '"version"' "$TMP/body" && ok "board: GET /api/version alone answers with no sign-in, from the hub ($(head -c 120 "$TMP/body"))" || bad "board, /api/version: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "https://$BOARD/api/version")
[ "$code" = 302 ] && ok "board: the probe route takes GET alone" || bad "board, POST /api/version: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "x-afk-door: probe" "https://$BOARD/api/status")
[ "$code" = 302 ] && ok "board: a forged probe header is sent to sign in" || bad "board, forged probe header: $code"

if curl -s -o /dev/null "https://$MACHINES/api/status"; then bad "machines: answered with no client certificate"; else ok "machines: no client certificate, no connection"; fi
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$TMP/key.pem" -subj "/CN=afk-hub-check" -out "$TMP/csr.pem" 2>/dev/null
kubectl --context "$CTX" -n afk apply -f - >/dev/null <<YAML
apiVersion: cert-manager.io/v1
kind: CertificateRequest
metadata:
  name: afk-hub-check
spec:
  issuerRef: { kind: Issuer, name: afk-hub-machines }
  duration: 1h
  usages: [client auth, digital signature]
  request: $(base64 < "$TMP/csr.pem" | tr -d '\n')
YAML
kubectl --context "$CTX" -n afk wait certificaterequest/afk-hub-check --for=condition=Ready --timeout=60s >/dev/null
kubectl --context "$CTX" -n afk get certificaterequest afk-hub-check -o jsonpath='{.status.certificate}' | base64 -d > "$TMP/cert.pem"
code=$(curl -s -o "$TMP/body" -w '%{http_code}' --cert "$TMP/cert.pem" --key "$TMP/key.pem" "https://$MACHINES/api/status")
[ "$code" = 403 ] && ok "machines: a certificate without afk's token is refused by afk ($(head -c 120 "$TMP/body"))" || bad "machines, cert without token: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' --cert "$TMP/cert.pem" --key "$TMP/key.pem" -H "Authorization: Bearer not-a-token" "https://$MACHINES/api/status")
[ "$code" = 403 ] && ok "machines: a certificate with a wrong token is refused" || bad "machines, wrong token: $code"

code=$(curl -s -o /dev/null -w '%{http_code}' "https://$DESIGNS/")
[ "$code" = 404 ] && ok "designs: a bare request reaches nothing" || bad "designs, bare: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' "https://$DESIGNS/api/status")
[ "$code" = 404 ] && ok "designs: the board's API isn't there" || bad "designs, /api/status: $code"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "https://$DESIGNS/")
[ "$code" = 404 ] && ok "designs: only GET and HEAD are routed" || bad "designs, POST: $code"

IP=$(dig +short "$BOARD" | tail -1)
open=$(python3 "$DIR/scan.py" "$IP")
[ "$open" = 443 ] && ok "scan: $IP has 443 open and nothing else" || bad "scan: $IP has open: ${open:-none}"
# Azure's load balancer, read through the user's `az login`. On EKS
# (AFK_CLOUD=aws, AFK-2143) the NLB's listeners are the door's Service's
# ports alone, which the scan above has already read from outside.
if [ "${AFK_CLOUD:-azure}" = azure ]; then
  NODE_RG=$(az aks show --subscription "$AFK_SUBSCRIPTION" -g "$AFK_HUB_RG" -n "$CTX" --query nodeResourceGroup -o tsv)
  rules=$(az network lb list --subscription "$AFK_SUBSCRIPTION" -g "$NODE_RG" --query "[].loadBalancingRules[].join('/', [protocol, to_string(frontendPort)])" -o tsv | sort -u | paste -sd, -)
  inbound=$(az network lb list --subscription "$AFK_SUBSCRIPTION" -g "$NODE_RG" --query "[].inboundNatRules[].frontendPort" -o tsv | paste -sd, -)
  [ "$rules" = Tcp/443 ] && [ -z "$inbound" ] && ok "load balancer: one rule, TCP 443, and no inbound NAT" || bad "load balancer rules: ${rules:-none}; inbound NAT: ${inbound:-none}"
fi

exit $fail
