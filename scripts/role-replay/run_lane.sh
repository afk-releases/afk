#!/bin/sh
# run_lane.sh CASE... : run_cases.sh for a second lane over the same arm, taking cases in the order given and
# stopping before it would take a case whose two neighbours below have runs of the arm, where another lane works
# up towards it. Each case is run as run_cases.sh runs it.
umask 077
cd "$(dirname "$0")"
W=${RR_WORK:?}; A=${ARMS:?}
prev() { n=$(echo "$1" | sed 's/^[A-Z]*0*//'); p=$((n - $2)); printf '%s%02d' "$(echo "$1" | sed 's/[0-9]*$//')" "$p"; }
for c in "$@"; do
  for k in 1 2; do q=$(prev "$c" $k); if ls -d "$W/cases/$q/runs/$A-"[123] >/dev/null 2>&1; then echo "lane stops before $c: $q is under way"; exit 0; fi; done
  sh run_cases.sh "$c" || exit $?
done
