# Sourced by deploy/hub/install.sh after ../delivery.sh (AFK-11039).
#
# cnpg_release NAME NAMESPACE CHART [release args…]: `release`, run again
# while one of CloudNativePG's webhooks doesn't answer. The API server calls
# mcluster.cnpg.io on every apply of a Cluster, so the hub chart's afk-pg
# can't be applied while the operator's pod has no ready endpoint, as a first
# install met once after helm's --wait in the cluster base had passed. Only
# "failed calling webhook" naming a *.cnpg.io webhook is run again: a
# webhook that answered and denied the request is a real refusal. Diff mode
# renders once.
#
# The bound keeps a run from waiting forever on an operator that never comes
# back, and stops it with a line a person can act on. At most
# AFK_CNPG_WEBHOOK_TRIES runs (30), AFK_CNPG_WEBHOOK_PAUSE seconds apart
# (10): about 5 minutes of pauses, against the operator's pod going from
# made to serving its webhook in 18 s on a fresh kind copy's first install
# (00:59:59 to 01:00:17 UTC, 29 Nov 2026), image pull included, and, scaled
# down there and up again, admitting afk-pg at the next run. Each run that is
# refused waits at most the webhook's own 10 s timeout, so the worst case,
# about 10 minutes, sits with the longest hub install delivered (21.8
# minutes) inside the hub delivery Job's hour (JOB_DEADLINE_S in
# src/lib/delivery/helm.ts).
cnpg_release() {
  applying || { release "$@"; return; }
  local tries=${AFK_CNPG_WEBHOOK_TRIES:-30} pause=${AFK_CNPG_WEBHOOK_PAUSE:-10} err i status
  err=$(mktemp)
  for ((i = 1; ; i++)); do
    status=0
    release "$@" 2>"$err" || status=$?
    cat "$err" >&2
    [ "$status" = 0 ] && break
    if ! grep -Eq 'failed calling webhook "[^"]*\.cnpg\.io"' "$err"; then
      rm -f "$err"
      return "$status"
    fi
    if [ "$i" -ge "$tries" ]; then
      rm -f "$err"
      echo "✗ CloudNativePG's webhook (cnpg-webhook-service in cnpg-system) still took no connections after $tries tries of $1's release, $pause s apart: read its operator's pod (kubectl -n cnpg-system get pods)" >&2
      return "$status"
    fi
    echo "CloudNativePG's webhook took no connection (try $i of $tries): $1's release again in $pause s" >&2
    sleep "$pause"
  done
  rm -f "$err"
}
