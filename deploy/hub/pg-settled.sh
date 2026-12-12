#!/usr/bin/env bash
#
# afk-pg settled before the delivery says it is done (AFK-13985). Helm's
# upgrade only writes Cluster afk-pg; CloudNativePG rolls its instances
# after, so a change to its pod spec once recreated staging's only instance
# minutes after the delivery had finished, and the soak read the lease its
# server lost in that gap as the candidate's crash. So install.sh takes the
# Cluster's digest before the release, and after it waits here until the
# Cluster has settled, which brings any roll the delivery started inside it.
#
#   deploy/hub/pg-settled.sh digest <kube context> <namespace> <cluster>
#   deploy/hub/pg-settled.sh wait <kube context> <namespace> <cluster> <digest before>
#
# The digest is of the Cluster's .spec and .metadata.annotations, since a
# restartedAt annotation rolls the pods without changing the spec.
# CloudNativePG 1.30 writes no observedGeneration on a Cluster, so a healthy
# read in the seconds after helm can come before the operator has seen the
# new spec; once it has, it reads 'Upgrading cluster' (or another phase)
# before it deletes any pod. So where the digest moved, the Cluster counts
# as settled only once it has read healthy, with every instance ready, for
# AFK_PG_SETTLE_STEADY reads in a row (12, a minute at the pause of 5 s),
# and any other read starts the count again; where it didn't, one such read
# will do. Best effort: past AFK_PG_SETTLE_BOUND reads (240, 20 minutes) it
# warns and exits 0, since helm has applied everything by then and failing
# the delivery would undo nothing.
set -uo pipefail

MODE="${1:?usage: $0 digest|wait <kube context> <namespace> <cluster> [digest before]}"
CTX="${2:?kube context}"
NS="${3:?namespace}"
NAME="${4:?cluster}"
k() { kubectl --context "$CTX" -n "$NS" "$@"; }

digest() {
  k get cluster "$NAME" -o jsonpath='{.spec}{"\n"}{.metadata.annotations}' 2>/dev/null | sha256sum | cut -d' ' -f1
}

case "$MODE" in
  digest) digest; exit 0 ;;
  wait) ;;
  *) echo "usage: $0 digest|wait <kube context> <namespace> <cluster> [digest before]" >&2; exit 2 ;;
esac

BEFORE="${5:-}"
PAUSE="${AFK_PG_SETTLE_PAUSE:-5}"
BOUND="${AFK_PG_SETTLE_BOUND:-240}"
STEADY=1
if [ "$(digest)" != "$BEFORE" ]; then
  STEADY="${AFK_PG_SETTLE_STEADY:-12}"
  echo "$NAME: the release changed its Cluster, so the delivery waits until CloudNativePG has settled it ($STEADY healthy reads in a row, ${PAUSE}s apart)"
fi

HEALTHY="Cluster in healthy state"
run=0
said=""
for ((i = 1; i <= BOUND; i++)); do
  state=$(k get cluster "$NAME" -o jsonpath='{.status.phase}|{.status.readyInstances}|{.spec.instances}' 2>/dev/null) || state="unread||"
  IFS='|' read -r phase ready want <<< "$state"
  now="${phase:-no phase}, ${ready:-0} of ${want:-?} instances ready"
  if [ "$phase" = "$HEALTHY" ] && [ -n "$want" ] && [ "${ready:-0}" = "$want" ]; then
    run=$((run + 1))
  else
    run=0
  fi
  if [ "$now" != "$said" ]; then
    echo "$NAME: $now"
    said="$now"
  fi
  if [ "$run" -ge "$STEADY" ]; then
    echo "✓ $NAME settled after ${SECONDS}s: $now"
    exit 0
  fi
  [ "$i" -lt "$BOUND" ] && sleep "$PAUSE"
done
echo "⚠ $NAME hadn't settled after $BOUND reads (${SECONDS}s): $now. The delivery goes on, since helm has applied everything; the alert poll and the probes read the store from here" >&2
exit 0
