#!/usr/bin/env bash
#
# An installation's export (AFK-2636): everything a hub owns, in one archive
# that deploy/hub/import.sh brings into a freshly installed hub on any
# cluster. The Admin's own command, in their own terminal; docs/INSTALL.md's
# *Moving an installation* is the guide.
#
#   deploy/hub/export.sh <hub directory> --new-keys [--keys-dir <dir>]
#   deploy/hub/export.sh <hub directory> [--out <file>]
#
# --new-keys makes the archive's two keys, once:
#   - the archive key, RSA-4096, here with this machine's openssl. Its private
#     half is written once, as one base64 line, to a mode-600 file in
#     --keys-dir (here by default), and never printed: move it into your
#     password manager and delete the file. Its public half is printed, for
#     the hub's values as export.archiveKey;
#   - the hub's signing key, Ed25519, made in afk's server pod and put
#     straight into OpenBao (deploy/hub/openbao/move.py, which takes two
#     recovery keys). Its public half is printed, for your password manager
#     beside the archive key and for the values as export.signingKey.
# Deliver both public halves in the hub's values; until then no export runs.
#
# Without --new-keys it runs the hub's export Job once (the CronJob
# afk-export, which the chart renders only once both public halves are set),
# and fetches what it writes to --out, by default
# ./<hub>-<UTC stamp>.afkmove here, mode 600. The archive is encrypted and
# signed inside the cluster, so nothing clear crosses to this machine, and the
# pod deletes its copy once fetched. The Job reads the store, OpenBao, the
# hub's home volume and its Secrets; it writes nothing to any of them.
set -euo pipefail

usage="usage: $0 <hub directory> [--out <file>] | <hub directory> --new-keys [--keys-dir <dir>]"
INST="$(cd "${1:?$usage}" && pwd)"
shift
DIR="$(cd "$(dirname "$0")" && pwd)"
NEW_KEYS=""
OUT=""
KEYS_DIR="$PWD"
while [ $# -gt 0 ]; do
  case "$1" in
    --new-keys) NEW_KEYS=1 ;;
    --out) OUT="${2:?$usage}"; shift ;;
    --keys-dir) KEYS_DIR="${2:?$usage}"; shift ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  shift
done
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
NS=afk
k() { kubectl --context "$CTX" "$@"; }
# The hub's name, its values' `name`, which names its archives.
VALUES="$INST/$AFK_HUB_VALUES"
HUB=$(sed -nE '/^name: *"?([A-Za-z0-9-]+)"? *(#.*)?$/{s//\1/p;q;}' "$VALUES" 2>/dev/null)
[ -n "$HUB" ] || { echo "✗ $VALUES names no hub (its \`name:\`)" >&2; exit 1; }

if [ -n "$NEW_KEYS" ]; then
  KEY_FILE="$KEYS_DIR/afk-archive-key-$HUB.txt"
  [ ! -e "$KEY_FILE" ] || { echo "✗ $KEY_FILE is already there: move it into your password manager and delete it first. Nothing was made." >&2; exit 1; }
  k -n "$NS" get deploy/afk-hub >/dev/null || { echo "✗ no afk-hub in $CTX: install the hub first" >&2; exit 1; }
  # The private half, piped from openssl straight into its file as one line: never on a
  # command line, in the environment or on the screen.
  ( umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 2>/dev/null | sed '/-----/d' | tr -d '\n' > "$KEY_FILE" )
  chmod 600 "$KEY_FILE"
  PUBLIC=$( { echo "-----BEGIN PRIVATE KEY-----"; fold -w 64 "$KEY_FILE"; echo; echo "-----END PRIVATE KEY-----"; } \
    | openssl pkey -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
  if [ ${#PUBLIC} -lt 500 ]; then
    rm -f "$KEY_FILE"
    echo "✗ openssl made no RSA key: nothing was kept" >&2
    exit 1
  fi
  echo "✓ the archive key's private half: $KEY_FILE (mode 600, never shown)"
  # The signing pair, made beside the server and kept in OpenBao.
  if ! python3 -I "${AFK_MOVE_PY:-$DIR/openbao/move.py}" --context "$CTX" new-keys; then
    echo "✗ the signing key wasn't made. The archive key's file stays; delete it, then run --new-keys again." >&2
    exit 1
  fi
  cat <<DONE

The archive key's public half, for the hub's values as export.archiveKey:

  $PUBLIC

Now:
  1. Put the private half, the one line in $KEY_FILE, in your password manager
     as "afk $HUB archive key", with the signing key's public half above beside
     it, then delete the file:  rm $KEY_FILE
  2. Set both public halves in the hub's values (export.archiveKey and
     export.signingKey), and deliver them. The local sample takes them in
     hub/hub.env instead, as AFK_EXPORT_ARCHIVE_KEY and AFK_EXPORT_SIGNING_KEY.
DONE
  exit 0
fi

# ---------------------------------------------------------------------------
k -n "$NS" get cronjob afk-export >/dev/null 2>&1 || {
  echo "✗ refused: the hub has no export, since its values don't set both export.archiveKey and export.signingKey. Run --new-keys, then deliver them." >&2
  exit 1
}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="${OUT:-$PWD/$HUB-$STAMP.afkmove}"
[ ! -e "$OUT" ] || { echo "✗ $OUT is already there" >&2; exit 1; }
JOB="afk-export-by-hand-$(date -u +%s)"
cleanup() { k -n "$NS" delete job "$JOB" --ignore-not-found --wait=false >/dev/null 2>&1 || true; rm -f "$OUT.partial"; }
trap cleanup EXIT

# The CronJob's own Job, but held until fetched and writing into the pod alone.
k -n "$NS" get cronjob afk-export -o json | python3 -I -c '
import json, sys
cron, name = json.load(sys.stdin), sys.argv[1]
job = {"apiVersion": "batch/v1", "kind": "Job",
       "metadata": {"name": name, "labels": {"app.kubernetes.io/part-of": "afk", "afk.dev/move": "export"}},
       "spec": cron["spec"]["jobTemplate"]["spec"]}
spec = job["spec"]["template"]["spec"]
for c in spec["containers"]:
    for e in c.get("env", []):
        if e["name"] == "AFK_EXPORT_HOLD":
            e["value"] = "3600"
spec["volumes"] = [{"name": "out", "emptyDir": {}} if v["name"] == "out" else v for v in spec["volumes"]]
print(json.dumps(job))
' "$JOB" | k -n "$NS" apply -f - >/dev/null
echo "Exporting $HUB ($JOB): the store, OpenBao, the home volume and the hub's Secrets"

POD=""
NAME=""
for _ in $(seq 1 720); do
  [ -n "$POD" ] || POD=$(k -n "$NS" get pods -l job-name="$JOB" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [ -n "$POD" ]; then
    PHASE=$(k -n "$NS" get pod "$POD" -o jsonpath='{.status.phase}' 2>/dev/null || true)
    if [ "$PHASE" = Failed ]; then
      k -n "$NS" logs "$POD" --all-containers --tail=20 >&2 || true
      echo "✗ the export failed: its pod's last lines are above" >&2
      exit 1
    fi
    if [ "$PHASE" = Running ]; then
      NAME=$(k -n "$NS" exec "$POD" -c pack -- sh -c 'cd /out && ls *.afkmove 2>/dev/null | head -1' 2>/dev/null || true) # pipefail-ok: the pod's sh, which sets no pipefail
      [ -z "$NAME" ] || break
    fi
  fi
  sleep 5
done
[ -n "$NAME" ] || { echo "✗ the export wrote nothing within an hour" >&2; exit 1; }

# Ciphertext alone crosses, and is written through a .partial, mode 600.
( umask 077; k -n "$NS" exec "$POD" -c pack -- cat "/out/$NAME" > "$OUT.partial" )
WANT=$(k -n "$NS" exec "$POD" -c pack -- stat -c %s "/out/$NAME")
GOT=$(wc -c < "$OUT.partial" | tr -d ' ')
[ "$WANT" = "$GOT" ] || { echo "✗ fetched $GOT of $WANT bytes: try again" >&2; exit 1; }
mv "$OUT.partial" "$OUT"
chmod 600 "$OUT"
# The pod deletes its copy once told, and ends.
k -n "$NS" exec "$POD" -c pack -- touch "/out/$NAME.fetched"
k -n "$NS" wait --for=condition=complete "job/$JOB" --timeout=120s >/dev/null || true
echo "✓ $OUT ($GOT bytes), encrypted to the archive key and signed by $HUB"
echo "  To import it: deploy/hub/import.sh <the new hub's directory> $OUT"
