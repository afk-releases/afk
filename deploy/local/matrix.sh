#!/usr/bin/env bash
#
# The local sample's version matrix (AFK-6901): the sample brought up from
# nothing on one kind node image and kubelet profile, then a pressure proof
# with scripted Dos that grow past their requests, recording what the cell
# reported its cluster can do and what came of each Do: grown in place,
# moved (evicted, OOM-killed or stalled, and what it came back asking),
# slowed, or killed.
#
#   deploy/local/matrix.sh <kind node image> [plain|swap|qos]
#
# With no profile named, up.sh's own for that version: what the sample runs.
#
# It takes the sample down first (down.sh), so run it only where the sample
# is yours to lose: a kind copy (AFK-6948), or a machine kept for it. Every
# Do it files is a scripted one, on the scripted account the hub's bundled
# seed makes, so nothing it runs holds a model key or spends. What it found
# goes in $AFK_MATRIX_OUT (deploy/local/.matrix unless named, which down.sh
# leaves): <version>-<profile>.json, and one markdown line in results.md.
#
# AFK_MATRIX_DOS names the Dos as JSON, each {"name", "mib", "seconds"}, or
# "mib": "node" for the node's whole allocatable, or "high" for a little past
# its memory.high under `qos`; "minutes" bounds how long each is watched.
# The default is matrix.py's DOS. AFK_MATRIX_UP=0 runs the proof again on
# the sample already up. Everything else up.sh reads (AFK_LOCAL_*)
# passes through, AFK_LOCAL_THROTTLE among them.
set -euo pipefail

LOCAL="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$LOCAL/../.." && pwd)"
IMAGE=${1:?usage: $0 <kind node image> [plain|swap|qos]}
PROFILE=${2:-default}
OUT=${AFK_MATRIX_OUT:-$LOCAL/.matrix}
CTX=kind-afk-local
VERSION=$(printf '%s' "$IMAGE" | sed -n 's/^[^:]*:\(v[0-9][0-9.]*\).*/\1/p')
[ -n "$VERSION" ] || { echo "✗ $IMAGE names no version tag (kindest/node:v1.N.M@sha256:…)" >&2; exit 2; }
mkdir -p "$OUT"
LOG="$OUT/$VERSION-$PROFILE.log"
step() { printf '\n== %s (%s)\n' "$*" "$(date +%H:%M:%S)"; }

if [ "${AFK_MATRIX_UP:-1}" = 0 ]; then
  # Again on the sample already up, as a run that stopped after up.sh left it.
  echo "✓ the sample as it is (AFK_MATRIX_UP=0)"
else
  step "The sample, from nothing, on $VERSION in profile $PROFILE"
  "$LOCAL/down.sh" > "$LOG" 2>&1 || { tail -20 "$LOG"; exit 1; }
  START=$(date +%s)
  env AFK_LOCAL_NODE_IMAGE="$IMAGE" ${2:+AFK_LOCAL_KUBELET="$PROFILE"} "$LOCAL/up.sh" >> "$LOG" 2>&1 || { tail -40 "$LOG"; exit 1; }
  echo "✓ up in $(( ($(date +%s) - START) / 60 )) min ($LOG)"
fi

step "The scripted account"
kubectl --context "$CTX" -n afk exec deploy/afk-hub -c afk -- env AFK_SEED_SCRIPTED_ACCOUNT=scripted node seed/hub-seed.mjs >> "$LOG" 2>&1 \
  || { tail -20 "$LOG"; exit 1; }
echo "✓ the board's default account is the scripted CLI's"

step "The pressure proof"
# Its password is read here and handed over on stdin, never printed.
kubectl --context "$CTX" -n dex get secret dex-admin -o jsonpath='{.data.password}' | base64 -d \
  | python3 -I -u "$LOCAL/matrix.py" --root "$ROOT" --context "$CTX" --ca "$LOCAL/.state/ca.crt" \
      --image "$IMAGE" --profile "$PROFILE" --throttle "${AFK_LOCAL_THROTTLE:-}" --out "$OUT" --dos "${AFK_MATRIX_DOS:-}"
