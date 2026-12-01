# Sourced by deploy/hub/install.sh (AFK-4937), after it defines k (kubectl on
# its context) and sources ../delivery.sh for applying and manifest.
#
# publish_internal_ca: the hub's internal CA's certificate (AFK-1063), read
# from cert-manager's Secret afk-internal-ca and published as the ConfigMap
# afk-internal-ca in openbao and afk. Only `.data.ca\.crt` is read, and the
# value read is never printed. A lookup that fails is tried again, up to
# AFK_CA_TRIES times, AFK_CA_WAIT seconds apart; still failing, or answering
# with no PEM certificate, it exits 1 naming the Secret and quoting kubectl,
# before anything is published. In diff mode a first install's Secret isn't
# issued yet, so NotFound, and nothing else, publishes "issued on apply".
publish_internal_ca() {
  local secret=cert-manager/afk-internal-ca tries=${AFK_CA_TRIES:-3} wait=${AFK_CA_WAIT:-5}
  local err b64 ca= i
  err=$(mktemp)
  for ((i = 1; i <= tries; i++)); do
    if b64=$(k -n cert-manager get secret afk-internal-ca --request-timeout=10s -o jsonpath='{.data.ca\.crt}' 2>"$err"); then
      : >"$err"
      break
    fi
    if ! applying && [[ $(<"$err") == *'(NotFound): secrets "afk-internal-ca" not found'* ]]; then
      ca="issued on apply"
      break
    fi
    [ "$i" -lt "$tries" ] && sleep "$wait"
  done
  if [ -s "$err" ] && [ -z "$ca" ]; then
    echo "The lookup of Secret $secret failed $tries times: $(<"$err")" >&2
    rm -f "$err"; exit 1
  fi
  rm -f "$err"
  if [ -z "$ca" ]; then
    [ -n "$b64" ] || { echo "Secret $secret holds no ca.crt" >&2; exit 1; }
    ca=$(base64 -d <<<"$b64" 2>/dev/null) || { echo "Secret $secret holds a ca.crt that isn't base64" >&2; exit 1; }
    [[ $ca == *'-----BEGIN CERTIFICATE-----'*'-----END CERTIFICATE-----'* ]] \
      || { echo "Secret $secret holds a ca.crt that isn't a PEM certificate" >&2; exit 1; }
  fi
  for ns in openbao afk; do
    k -n "$ns" create configmap afk-internal-ca --from-literal=ca.crt="$ca" \
      --dry-run=client -o yaml | manifest >/dev/null
  done
}
