#!/bin/sh
# run_cases.sh CASE... : per case, each arm in $ARMS (default "A B") three runs at once, an arm after the other so an
# arm's runs share the prompt cache, then a judge for each run. Resumable: a run whose summary did not end on a limit,
# an error or a timeout is kept, and a judged run is not judged again. Before each case, $RR_GATE (a command) is run
# where it is set, and the batch stops where it exits non-zero: the pacing the replay's spend terms set.
# $RR_RUN_TIMEOUT (seconds, default 3300) bounds each run from outside, above the arm's own `minutes`.
umask 077
cd "$(dirname "$0")"
ARMS=${ARMS:-A B}
W=${RR_WORK:?}
kept() { [ -f "$W/cases/$1/runs/$2-$3/summary.json" ] && ! grep -qE '"end": "(limit|error|timeout)"' "$W/cases/$1/runs/$2-$3/summary.json"; }
for c in "$@"; do
  if [ -n "$RR_GATE" ] && ! sh -c "$RR_GATE"; then echo "gate closed before case $c $(date -u +%H:%M)"; exit 3; fi
  for a in $ARMS; do
    for r in 1 2 3; do kept "$c" "$a" "$r" || timeout "${RR_RUN_TIMEOUT:-3300}" python3 driver.py "$c" "$a" "$r" & done; wait
  done
  for a in $ARMS; do
    for r in 1 2 3; do { [ -f "$W/cases/$c/runs/$a-$r/judge.json" ] || { kept "$c" "$a" "$r" && python3 judge.py "$c" "$a" "$r"; }; } & done; wait
  done
  echo "case $c complete $(date -u +%H:%M)"
done
