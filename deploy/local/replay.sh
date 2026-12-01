#!/usr/bin/env bash
#
# Replayed sessions on the local sample (AFK-2629): six Dos and an
# exploration, each a scripted session playing back a real one's memory,
# page cache and CPU from replay-profiles.json, on the sample already up.
#
#   deploy/local/replay.sh <label> [--align] [--only name,name] [--learned] [--short N]
#
# --align starts every replay at once with its peak at the same moment;
# without it each plays from its own start as the cell hands it over.
# --learned puts each profile in a product of its own, kept across runs, so
# its sessions ask what its earlier lives learned (AFK-11422), and --short N
# plays only the N samples about each peak: ten such runs, then one with
# --align --learned, show what the learned sizes hold at the peaks. What
# it found goes in $AFK_MATRIX_OUT (deploy/local/.matrix unless named):
# replay-<label>.json. Every session is scripted, on the scripted account
# the hub's bundled seed makes, so nothing it runs holds a model key or
# spends. Run it only where the sample is yours to load: a kind copy
# (AFK-6948), or a machine kept for it.
set -euo pipefail

LOCAL="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$LOCAL/../.." && pwd)"
LABEL=${1:?usage: $0 <label> [--align] [--only name,name] [--learned] [--short N]}
shift
OUT=${AFK_MATRIX_OUT:-$LOCAL/.matrix}
CTX=kind-afk-local
mkdir -p "$OUT"

kubectl --context "$CTX" -n afk exec deploy/afk-hub -c afk -- env AFK_SEED_SCRIPTED_ACCOUNT=scripted node seed/hub-seed.mjs > "$OUT/replay-$LABEL.log" 2>&1 \
  || { tail -20 "$OUT/replay-$LABEL.log"; exit 1; }
echo "✓ the board's default account is the scripted CLI's"
# Its password is read here and handed over on stdin, never printed.
kubectl --context "$CTX" -n dex get secret dex-admin -o jsonpath='{.data.password}' | base64 -d \
  | python3 -I -u "$LOCAL/replay.py" --root "$ROOT" --context "$CTX" --ca "$LOCAL/.state/ca.crt" --out "$OUT" --label "$LABEL" "$@"
