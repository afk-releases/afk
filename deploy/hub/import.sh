#!/usr/bin/env bash
#
# An installation's import (AFK-2636): an archive deploy/hub/export.sh wrote,
# brought into a freshly installed hub on any cluster. The Admin's own
# command, in their own terminal; docs/INSTALL.md's *Moving an installation*
# is the guide, and says what comes after.
#
#   deploy/hub/import.sh <hub directory> <archive> [--replace]
#
# It asks for the archive key's private half (hidden) and the exporting hub's
# signing key's public half, both from your password manager. Then, in a pod
# of its own in the hub's namespace (afk-move-import), it:
#   1. verifies the archive's signature and its payload's hash, and refuses
#      an unsigned, tampered or foreign archive; then reads every entry, and
#      refuses the whole archive where any would land outside its root (a
#      ../, an absolute path, a link out). Only then does it decrypt into the
#      pod's own scratch. A refusal writes nothing to the hub;
#   2. refuses where this hub's board already holds a product, unless
#      --replace says to replace it; and where the archive's OpenBao and
#      store can't go where this hub keeps them (its seal, its schema);
#   3. stops afk's server, and replaces the store's schema with the archive's
#      dump, the home volume with its home, and the hub's Secrets (its Claude
#      accounts, its GitHub App) with its own;
#   4. force-restores OpenBao's raft snapshot, with a root token from this
#      OpenBao's recovery keys (deploy/hub/openbao/move.py), and restarts it
#      on the seal the snapshot was made under: on a static seal, the
#      archive's key, which it gives OpenBao's Secret openbao-seal; on a KMS
#      seal, the old hub's key, which the guide has this hub's OpenBao name
#      first;
#   5. starts afk's server again, and deletes its pod and that pod's rights.
# The private half goes to the pod on stdin, and the clear payload is never
# outside it. Nothing is printed but names, counts and what to do next.
set -euo pipefail

usage="usage: $0 <hub directory> <archive> [--replace]"
INST="$(cd "${1:?$usage}" && pwd)"
ARCHIVE="${2:?$usage}"
REPLACE=""
[ "${3:-}" = "--replace" ] && REPLACE=1
[ -z "${3:-}" ] || [ -n "$REPLACE" ] || { echo "$usage" >&2; exit 2; }
[ -f "$ARCHIVE" ] || { echo "✗ no archive at $ARCHIVE" >&2; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
NS=afk
POD=afk-move-import
k() { kubectl --context "$CTX" "$@"; }
in_pod() { k -n "$NS" exec -i "$POD" -c "$1" -- "${@:2}"; }

k -n "$NS" get deploy/afk-hub >/dev/null || { echo "✗ no afk-hub in $CTX: install the new hub first" >&2; exit 1; }
DEPLOY=$(k -n "$NS" get deploy/afk-hub -o json)
dep() { python3 -I -c "import json,sys; d=json.load(sys.stdin); print($1)" <<<"$DEPLOY"; }
IMAGE=$(dep 'd["spec"]["template"]["spec"]["containers"][0]["image"]')
REPLICAS=$(dep 'd["spec"]["replicas"]')
DB_URL=$(dep 'next(e["value"] for e in d["spec"]["template"]["spec"]["containers"][0]["env"] if e["name"] == "HARNESS_DB")')
SCHEMA=$(sed -nE 's/.*search_path=([A-Za-z0-9_]+).*/\1/p' <<<"$DB_URL")
DATABASE=$(sed -nE 's|.*/([A-Za-z0-9_]+)\?.*|\1|p' <<<"$DB_URL")
# The Secrets afk's server mounts: the only ones an archive's may replace.
MOUNTED=$(dep '" ".join(v["secret"]["secretName"] for v in d["spec"]["template"]["spec"]["volumes"] if "secret" in v and v["name"] in ("accounts", "github-app"))')
CLAIM=$(dep 'next(v["persistentVolumeClaim"]["claimName"] for v in d["spec"]["template"]["spec"]["volumes"] if v["name"] == "home")')
PG_IMAGE=$(k -n "$NS" get cluster.postgresql.cnpg.io afk-pg -o jsonpath='{.spec.imageName}')
TLS=""
k -n "$NS" get configmap afk-internal-ca >/dev/null 2>&1 && TLS=1

# The fresh-hub check: the board this would replace.
PRIMARY=$(k -n "$NS" get cluster.postgresql.cnpg.io afk-pg -o jsonpath='{.status.currentPrimary}')
PRODUCTS=$(k -n "$NS" exec "$PRIMARY" -c postgres -- psql -d "$DATABASE" -Atc \
  "SELECT CASE WHEN to_regclass('$SCHEMA.products') IS NULL THEN 0 ELSE (SELECT count(*) FROM $SCHEMA.products) END")
if [ "$PRODUCTS" != 0 ] && [ -z "$REPLACE" ]; then
  echo "✗ refused: this hub's board already holds $PRODUCTS products, which an import replaces. Import into a fresh hub, or say --replace to replace them. Nothing was written." >&2
  exit 1
fi

read -rsp "The archive key's private half (from your password manager): " ARCHIVE_KEY; echo >&2
read -rp "The exporting hub's signing key's public half: " SIGNING_KEY
[[ "$ARCHIVE_KEY" =~ ^[A-Za-z0-9+/]+=*$ ]] || { echo "✗ the private half is one base64 line" >&2; exit 1; }
[[ "$SIGNING_KEY" =~ ^[A-Za-z0-9+/]+=*$ ]] || { echo "✗ the public half is one base64 line" >&2; exit 1; }

STOPPED=""
cleanup() {
  status=$?
  unset ARCHIVE_KEY
  k -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  k -n "$NS" delete rolebinding,role,serviceaccount afk-move-import --ignore-not-found >/dev/null 2>&1 || true
  k -n openbao delete rolebinding,role afk-move-import --ignore-not-found >/dev/null 2>&1 || true
  if [ -n "$STOPPED" ]; then
    k -n "$NS" scale deploy/afk-hub --replicas="$REPLICAS" >/dev/null 2>&1 || true
  fi
  [ $status -eq 0 ] || echo "✗ the import stopped; its pod and rights are gone, and afk's server is started again" >&2
}
trap cleanup EXIT

# The pod's rights, for this run alone: the hub's Secrets, and OpenBao's seal key (import-rbac.sh).
. "$DIR/import-rbac.sh"
k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: ServiceAccount
metadata: { name: afk-move-import, namespace: $NS }
---
$(import_rbac "$NS" "$MOUNTED")
YAML
CA_MOUNT=""
CA_VOLUME=""
PG_TLS=""
if [ -n "$TLS" ]; then
  PG_TLS="- { name: PGSSLMODE, value: verify-full }
        - { name: PGSSLROOTCERT, value: /etc/afk-internal-ca/ca.crt }"
  CA_MOUNT="- { name: internal-ca, mountPath: /etc/afk-internal-ca, readOnly: true }"
  CA_VOLUME="- { name: internal-ca, configMap: { name: afk-internal-ca } }"
fi
k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $POD
  namespace: $NS
  labels: { afk.dev/move: import }
spec:
  serviceAccountName: afk-move-import
  restartPolicy: Never
  # Beside the server, whose ReadWriteOnce home it then takes over.
  affinity:
    podAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            topologyKey: kubernetes.io/hostname
            labelSelector: { matchLabels: { app: afk-hub } }
  securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: move
      image: $IMAGE
      command: [sleep, "86400"]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: work, mountPath: /work }
        - { name: home, mountPath: /data }
        $CA_MOUNT
    - name: pg
      image: $PG_IMAGE
      command: [sleep, "86400"]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      env:
        - { name: PGHOST, value: afk-pg-rw.$NS.svc }
        - { name: PGUSER, value: afk }
        - { name: PGDATABASE, value: "$DATABASE" }
        - { name: PGPASSFILE, value: /tmp/pgpass }
        $PG_TLS
      volumeMounts:
        - { name: work, mountPath: /work }
        - { name: tmp, mountPath: /tmp }
        - { name: pg, mountPath: /etc/afk-pg, readOnly: true }
        $CA_MOUNT
  volumes:
    - { name: work, emptyDir: {} }
    - { name: tmp, emptyDir: { medium: Memory, sizeLimit: 1Mi } }
    - { name: home, persistentVolumeClaim: { claimName: $CLAIM } }
    - { name: pg, secret: { secretName: afk-pg-app, items: [{ key: password, path: password }] } }
    $CA_VOLUME
YAML
k -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=300s >/dev/null

# ---------------------------------------------------------------------------
echo "== Verifying $(basename "$ARCHIVE")"
( in_pod move sh -c 'umask 077; cat > /work/in.afkmove' ) < "$ARCHIVE"
SUMMARY=$(printf '%s' "$ARCHIVE_KEY" | in_pod move node seed/move-archive.mjs unpack --in /work/in.afkmove --stage /work/stage --signing-key "$SIGNING_KEY") \
  || { echo "✗ refused: nothing was written to this hub" >&2; exit 1; }
unset ARCHIVE_KEY
in_pod move rm -f /work/in.afkmove
field() { python3 -I -c "import json,sys; print(json.load(sys.stdin)$1)" <<<"$SUMMARY"; }
FROM=$(field '["hub"]')
SEAL=$(field '["seal"]')
FROM_SCHEMA=$(field '["schema"]')
SECRETS=$(python3 -I -c 'import json,sys; print(" ".join(json.load(sys.stdin)["secrets"]))' <<<"$SUMMARY")
echo "✓ signed by $FROM on $(field '["createdAt"]'), $(field '["entries"]') entries, every one inside its root"

if [ "$FROM_SCHEMA" != "$SCHEMA" ]; then
  echo "✗ refused: the archive's store is schema $FROM_SCHEMA, and this hub's is $SCHEMA (postgres.schema in its values). Nothing was written." >&2
  exit 1
fi
if [ "$SEAL" = static ] && ! k -n openbao get secret openbao-seal >/dev/null 2>&1; then
  echo "✗ refused: the archive's OpenBao is on a static seal, and this hub's isn't. Install it on a static seal first, then migrate (docs/INSTALL.md, Moving an installation). Nothing was written." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
echo "== Stopping afk's server"
STOPPED=1
k -n "$NS" scale deploy/afk-hub --replicas=0 >/dev/null
k -n "$NS" wait --for=delete pod -l app=afk-hub --timeout=300s >/dev/null 2>&1 || true

echo "== The store: schema $SCHEMA"
in_pod pg sh -ec '
  umask 077
  printf "*:*:*:afk:%s\n" "$(cat /etc/afk-pg/password)" > /tmp/pgpass
  psql -v ON_ERROR_STOP=1 -qc "DROP SCHEMA IF EXISTS \"$1\" CASCADE"
  # The schema is made here, and the entry the dump holds for it left out of the restore, so that
  # pg_trgm, which lives in public (migrations.ts) and which dropping public, where the local
  # sample keeps its store, took with it, is there before the indexes that use it: a dump of
  # one schema carries no extension (AFK-10245).
  psql -v ON_ERROR_STOP=1 -qc "CREATE SCHEMA \"$1\""
  psql -v ON_ERROR_STOP=1 -qc "CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public"
  pg_restore -l /work/stage/pg/store.dump | grep -v " SCHEMA - $1 " > /tmp/restore.list
  pg_restore --no-owner --no-privileges --exit-on-error -L /tmp/restore.list -d "$PGDATABASE" /work/stage/pg/store.dump
  rm -f /tmp/pgpass /tmp/restore.list /work/stage/pg/store.dump
' sh "$SCHEMA"
echo "✓ the store restored"

echo "== The home volume"
# What is in the volume, not the volume's own root: the pod may not set the times of the mount
# point it doesn't own, as a local sample's isn't (AFK-10245).
in_pod move sh -ec 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && find /work/stage/home -mindepth 1 -maxdepth 1 -exec cp -a -t /data/ {} + && rm -rf /work/stage/home'
echo "✓ the home volume restored"

for s in $SECRETS; do
  if [[ " $MOUNTED " == *" $s "* ]]; then
    in_pod move sh -ec 'kubectl create secret generic "$1" --from-file="/work/stage/secrets/$1" --dry-run=client -o yaml | kubectl apply -f - >/dev/null' sh "$s"
    echo "✓ Secret $s restored"
  else
    echo "· Secret $s left out: this hub's server mounts no Secret of that name (server.claudeAccountsSecret or githubAppSecret)"
  fi
done

echo "== OpenBao: its snapshot, with this hub's recovery keys"
python3 -I "$DIR/openbao/move.py" --context "$CTX" restore --import-pod "$POD"
if [ "$SEAL" = static ]; then
  # The snapshot opens on the seal it was made under: the archive's key.
  in_pod move sh -ec 'kubectl -n openbao create secret generic openbao-seal --from-file=key=/work/stage/openbao/seal.key --dry-run=client -o yaml | kubectl apply -f - >/dev/null'
fi
in_pod move rm -rf /work/stage/openbao
k -n openbao delete pod openbao-0 >/dev/null
sleep 5
# On a KMS seal, it opens only where this hub's OpenBao names the old hub's key (the guide's step before this).
k -n openbao wait --for=condition=Ready pod/openbao-0 --timeout=300s >/dev/null \
  || { echo "✗ OpenBao didn't come back unsealed on $FROM's seal: kubectl -n openbao logs openbao-0" >&2; exit 1; }
echo "✓ OpenBao restored, and unsealed on $FROM's seal"

echo "== Starting afk's server"
k -n "$NS" scale deploy/afk-hub --replicas="$REPLICAS" >/dev/null
STOPPED=""
k -n "$NS" rollout status deploy/afk-hub --timeout=600s >/dev/null
cat <<DONE

✓ $FROM's installation is imported into this hub. What comes next is yours
  (docs/INSTALL.md, Moving an installation):
  1. python3 deploy/hub/openbao/cells.py --context $CTX, with two of $FROM's
     OpenBao recovery keys: OpenBao is $FROM's now, and this points it at
     this hub's server;
  2. re-join each cell to this hub (deploy/cell/install.sh);
  3. sign in through this hub's identity provider, and link each person to
     their recorded identity;
  4. start the rested sessions you want back.
DONE
