#!/usr/bin/env python3
"""
The M5's OpenBao, moved into a hub's (AFK-2541): the cutover's step, and the
user's command, never a session's, since it reads the M5's unseal key and
holds a root token for part of its length. Standard library only; kubectl
reaches the cluster, and the Mac's `security` the Keychain.

  python3 deploy/hub/openbao/restore.py --context <the hub's context>
      [--file <snapshot> | --blob <name>] [--typed] [--overwrite-restored]
  python3 deploy/hub/openbao/restore.py --context <the hub's context> --resume

In one run:
  1. refuses a target that is the M5's own OpenBao: a context whose API server
     is the M5's (`colima`) in namespace `openbao`, or any OpenBao that is not
     on an auto-unseal seal, as the M5's Shamir one is not;
  2. takes the snapshot, once step 3's check has passed: by default a fresh
     one of the M5's, taken after the switch's stop (AFK-3356). Before any
     root is generated it reads the moved mark (AFK-3354) from the M5's
     afk-pg (`kubectl --context colima`, psql in its primary) and refuses,
     with nothing done, until `scripts/switch-off-m5.mts` has written it.
     Then it runs a Job from the M5's own `openbao-snapshot` CronJob, which
     uploads `openbao/<stamp>.snap`, refuses a stamp earlier than the mark,
     and fetches exactly that blob from the backup store the hub's own
     snapshot CronJob writes to, in a pod running as openbao/openbao's
     workload identity (no SAS). So the snapshot holds every write up to the
     stop, the switch's last credential step's among them, where the 03:30
     nightly would miss them. Or it takes the blob `--blob` names there, as a
     rehearsal does on an M5 still serving; or the file `--file` names;
  3. generates a root token on the hub's OpenBao from its recovery keys
     (cells.py's generate_root: init.py's two of three, typed at a hidden
     prompt), and with it refuses a store a restore has already finished
     (AFK-3272): one with the auth mount `jwt-board`, which the M5's
     snapshot brings, as board.py does on a hub that never had one
     (AFK-5931): either way it already holds a board. It revokes the root and stops there, before the fetch,
     with nothing changed, unless `--overwrite-restored` names that case,
     which the switch never does. Then it saves the hub's own snapshot beside
     you as `openbao-<context>-before-<stamp>-<hub|restored>.snap`, the
     target's state as it was, never over an earlier one, to roll back to,
     and force-restores the snapshot into openbao-0. The restore replaces
     the token store, so the root token goes with it, and OpenBao seals;
  4. deletes openbao-0, so the StatefulSet starts it again, and OpenBao
     reads its storage's Shamir seal against its Key Vault seal: migration.
     It waits for the new pod to run, then for `sys/seal-status` to answer,
     making the port-forward again whenever the last one has exited or
     stopped answering, within one deadline (AFK-3430). The pod isn't
     Ready to wait on: the chart's `bao status` probe fails while sealed;
  5. migrates the seal with the M5's unseal key, read from the login
     Keychain (`afk-openbao-unseal`), or typed at a hidden prompt where it is
     not there or with `--typed`. Unsealing with `migrate` moves the barrier
     onto Key Vault, and the M5's unseal key becomes the recovery key;
  6. waits for `sys/health` to answer 200;
  7. rekeys the recovery seal off the M5's key with that same key, as
     rekey.py does (AFK-2574): a root token from it, OpenBao's authenticated
     `sys/rotate/recovery` to 3 new keys, threshold 2, printed once for the
     user's password manager and standing only once 2 of them are typed
     back, and the root revoked on every path. So the M5's unseal key opens
     only the M5's own OpenBao, and nothing of the hub's waits on the M5's
     Keychain.

A snapshot already on an auto-unseal seal, as the hub's own `before` one is,
needs no migration: step 4's restart unseals it through Key Vault, and the run
ends there. So the same command rolls back, over the restore it undoes:
`--file openbao-<context>-before-<stamp>-hub.snap --overwrite-restored`.
The last line says how the run ended: what was restored, whether the seal
migrated, whether the rekey verified, and, read from `sys/seal-status`, that
it is unsealed and not migrating, with the recovery seal's shares and
threshold. It is the step's evidence. Where openbao-0 doesn't answer within
the restart's deadline, the last line says whether the force-restore went in
and names the `--resume` run that picks up from there.

`--resume` never restores: it starts from where OpenBao is. Sealed, it
restarts it; sealed in migration, it goes on from step 5; unsealed on the
M5's key alone (1 share, threshold 1, which init.py never makes), from step
7; unsealed on its own seal, it only reads the closing status. A plain run
again after a failure does the same from the first three, but over an
unsealed store it restores, as a rollback's re-run would.

Straight after, before a cell dispatches, the user runs cells.py, which puts
back what only the hub's OpenBao held (AFK-1935), re-points the restored
`jwt-board` at the hub's board key (AFK-2005), and rebinds the role
`snapshot` to openbao/openbao, from 2 of the keys step 7 printed.

Every command names `--context`, since the M5's OpenBao has the same
namespace, pod and PVC names.

On EKS (AFK-3006) the hub's snapshot CronJob, which install.sh made from
hub.env's AFK_CLOUD=aws, names an S3 bucket rather than a storage account,
and that is what this reads to tell the clouds apart. There is no M5 there,
so step 2 takes the hub's own newest `<AFK_SNAPSHOT_PREFIX><stamp>.snap` (or
the object `--blob` names) from the bucket, in a pod running as
openbao/openbao's IAM role, which EKS Pod Identity gives that service account
(AFK-2146), through snapshot.py's own credentials, SigV4 and listing helpers;
a snapshot already on the KMS seal, it ends after step 4, as the rollback
does.
"""
import datetime as dt
import getpass
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Beside this file, which `python3 -I` (deploy/local/up.sh) leaves off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cells  # noqa: E402  beside this file: its kubectl, its calls, its generate_root
import rekey  # noqa: E402  beside this file: the rekey off the M5's key, and its Keychain read

arg = cells.arg
CTX = cells.CTX
NS = arg("--namespace", "openbao")  # a rehearsal's throwaway namespace; a hub's is openbao
POD = cells.POD
FILE = arg("--file")
BLOB = arg("--blob")
TYPED = rekey.TYPED
# The one deliberate overwrite of a finished restore: the rollback's.
OVERWRITE = "--overwrite-restored" in sys.argv
# Picks up after a restore, and never restores.
RESUME = "--resume" in sys.argv
KEYCHAIN_ITEM = rekey.KEYCHAIN_ITEM
M5_CONTEXT = "colima"
# The M5's nightly snapshots, beside the hub's own.
M5_PREFIX = "openbao/"
M5_SNAPSHOT_NAME = re.compile(r"\buploaded (openbao/(\d{8}T\d{6}Z)\.snap)\b")
# How long the M5's snapshot Job may take: its pod, a raft snapshot and an upload.
M5_SNAPSHOT_WAIT = 600
# The pod that fetches the snapshot, as the hub's snapshot CronJob runs.
FETCH_IMAGE = "python:3.13-alpine@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5"
FETCH_POD = "openbao-restore-fetch"
# How long openbao-0 has, from its deletion, to run again and answer
# seal-status: its Key Vault plugin is fetched and its seal read first.
RESTART_DEADLINE = 300
# Failed tries through a live port-forward before it is made again.
FORWARD_TRIES = 10

# Run in that pod, from stdin: the newest M5 snapshot (or the one named),
# exchanged for with the workload identity's federated token, to stdout.
FETCH_AZURE = r'''
import json, os, re, sys, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
form = urllib.parse.urlencode({
    "client_id": os.environ["AZURE_CLIENT_ID"],
    "scope": "https://storage.azure.com/.default",
    "grant_type": "client_credentials",
    "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    "client_assertion": open(os.environ["AZURE_FEDERATED_TOKEN_FILE"]).read().strip(),
}).encode()
url = f"{os.environ['AZURE_AUTHORITY_HOST'].rstrip('/')}/{os.environ['AZURE_TENANT_ID']}/oauth2/v2.0/token"
with urllib.request.urlopen(urllib.request.Request(url, data=form, method="POST"), timeout=60) as res:
    token = json.loads(res.read())["access_token"]
base = f"https://{os.environ['ACCOUNT']}.blob.core.windows.net/{os.environ['CONTAINER']}"
h = {"Authorization": f"Bearer {token}", "x-ms-version": "2023-11-03"}
name = os.environ.get("BLOB")
if not name:
    prefix = os.environ["PREFIX"]
    pattern = re.compile("^" + re.escape(prefix) + r"\d{8}T\d{6}Z\.snap$")
    names, marker = [], ""
    while True:
        q = f"restype=container&comp=list&prefix={urllib.parse.quote(prefix)}" + (f"&marker={urllib.parse.quote(marker)}" if marker else "")
        with urllib.request.urlopen(urllib.request.Request(f"{base}?{q}", headers=h), timeout=120) as res:
            root = ET.fromstring(res.read())
        names += [e.text for e in root.iter("Name") if pattern.match(e.text or "")]
        marker = root.findtext("NextMarker") or ""
        if not marker:
            break
    if not names:
        sys.exit(f"no {prefix}<stamp>.snap in {base}")
    name = max(names)
with urllib.request.urlopen(urllib.request.Request(f"{base}/{urllib.parse.quote(name)}", headers=h), timeout=600) as res:
    data = res.read()
print(name, file=sys.stderr)
sys.stdout.buffer.write(data)
'''

# On EKS, the same from the bucket: snapshot.py's source, sent ahead of this as
# SNAPSHOT_PY and run under another name, so its main() doesn't.
FETCH_S3 = r'''
import os, sys
snap = {"__name__": "snapshot"}
exec(compile(SNAPSHOT_PY, "snapshot.py", "exec"), snap)
creds = snap["aws_credentials"]()
name = os.environ.get("BLOB")
if not name:
    names = [n for n in snap["s3_names"](creds) if snap["SNAPSHOT_NAME"].match(n or "")]
    if not names:
        sys.exit(f"no {snap['PREFIX']}<stamp>.snap in s3://{snap['BUCKET']}")
    name = max(names)
data = snap["s3"](creds, "GET", name)
print(name, file=sys.stderr)
sys.stdout.buffer.write(data)
'''


def fetch_s3_script():
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "snapshot.py")) as f:
        return f"SNAPSHOT_PY = {f.read()!r}\n{FETCH_S3}"


def kubectl(*args, **kw):
    return subprocess.run(["kubectl", "--context", CTX, *args], capture_output=True, check=True, **kw).stdout


def m5kubectl(*args):
    """kubectl on the M5's own cluster: only ever read, but for the snapshot Job."""
    res = subprocess.run(["kubectl", "--context", M5_CONTEXT, *args], capture_output=True)
    if res.returncode != 0:
        raise SystemExit(f"✗ kubectl --context {M5_CONTEXT} {' '.join(args[:4])}: {res.stderr.decode(errors='replace').strip()[-400:]}")
    return res.stdout.decode()


def m5_psql(sql):
    primary = m5kubectl("-n", "afk", "get", "cluster", "afk-pg", "-o", "jsonpath={.status.currentPrimary}").strip()
    return m5kubectl("-n", "afk", "exec", primary, "-c", "postgres", "--",
                     "psql", "-d", "afk", "-v", "ON_ERROR_STOP=1", "-Atc", sql).strip()


def m5_moved_mark():
    """The M5's moved mark (AFK-3354): the hub it names and its time as a
    snapshot's stamp, or None where the store holds none. Read in the real
    board's schema, `public` of database afk (history-grants.sql), where an
    absent table is a store that never moved."""
    if m5_psql("SELECT to_regclass('public.board_moved') IS NOT NULL") != "t":
        return None
    row = m5_psql("SELECT hub || ' ' || to_char(at AT TIME ZONE 'UTC', 'YYYYMMDD\"T\"HH24MISS\"Z\"') FROM public.board_moved")
    if not row:
        return None
    hub, _, stamp = row.partition(" ")
    return {"hub": hub, "stamp": stamp}


def require_moved_mark():
    mark = m5_moved_mark()
    if not mark:
        raise SystemExit(
            "✗ the M5's store holds no moved mark, so its board may still be writing: nothing done. "
            "Run the switch's stop (scripts/switch-off-m5.mts) first, and this again once it has printed FINAL LSN. "
            "A rehearsal on an M5 still serving names its snapshot with --blob")
    print(f"✓ the M5's store holds the moved mark, to {mark['hub']} at {mark['stamp']}")
    return mark


def fresh_m5_snapshot(mark):
    """A snapshot of the M5's OpenBao taken now, by a Job from its own
    `openbao-snapshot` CronJob: the blob it uploaded, refused where its stamp
    isn't after the mark's."""
    job = f"openbao-snapshot-switch-{dt.datetime.now(dt.timezone.utc):%Y%m%d%H%M%S}"
    m5kubectl("-n", "openbao", "create", "job", "--from=cronjob/openbao-snapshot", job)
    print(f"· the M5's snapshot Job {job} started")
    for _ in range(M5_SNAPSHOT_WAIT // 2):
        state = m5kubectl("-n", "openbao", "get", "job", job, "-o",
                          'jsonpath={.status.conditions[?(@.status=="True")].type}').split()
        if "Complete" in state or "Failed" in state:
            break
        time.sleep(2)
    else:
        raise SystemExit(f"✗ the M5's snapshot Job {job} didn't finish within {M5_SNAPSHOT_WAIT} s: "
                         f"kubectl --context {M5_CONTEXT} -n openbao logs job/{job}")
    logs = m5kubectl("-n", "openbao", "logs", f"job/{job}")
    found = M5_SNAPSHOT_NAME.search(logs)
    if "Failed" in state or not found:
        raise SystemExit(f"✗ the M5's snapshot Job {job} uploaded nothing: {logs.strip()[-400:]}")
    name, stamp = found.groups()
    if stamp <= mark["stamp"]:
        raise SystemExit(f"✗ the M5's snapshot {name} is no later than the moved mark at {mark['stamp']}: nothing restored")
    print(f"✓ the M5's OpenBao snapshotted after the mark, as {name}")
    return name


def server_of(context):
    """The API server a kube context reaches, or None where it has none."""
    res = subprocess.run(
        ["kubectl", "config", "view", "--raw", "-o",
         f"jsonpath={{.clusters[?(@.name==\"{cluster_of(context)}\")].cluster.server}}"],
        capture_output=True, text=True,
    )
    return res.stdout.strip() or None


def cluster_of(context):
    res = subprocess.run(
        ["kubectl", "config", "view", "-o", f"jsonpath={{.contexts[?(@.name==\"{context}\")].context.cluster}}"],
        capture_output=True, text=True,
    )
    return res.stdout.strip()


def refuse_the_m5():
    """The M5's OpenBao is the real board's, and has the hub's names."""
    if NS != "openbao":
        return
    target = server_of(CTX)
    if CTX == M5_CONTEXT or (target and target == server_of(M5_CONTEXT)):
        raise SystemExit(f"✗ {CTX} is the M5's own cluster, and namespace openbao its OpenBao: this script never restores over it")


def cron_env():
    """The hub's snapshot CronJob's environment, which names its cloud's store."""
    cron = json.loads(kubectl("-n", NS, "get", "cronjob", "openbao-snapshot", "-o", "json"))
    return {e["name"]: e.get("value", "") for e in cron["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}


def takes_the_m5s():
    """Whether this run snapshots the M5 afresh: on AKS, with nothing named."""
    return not FILE and not BLOB and not cron_env().get("AFK_SNAPSHOT_BUCKET")


def snapshot(mark=None):
    """The snapshot's bytes, and what it is. `mark` is the M5's moved mark,
    which a run that takes the M5's own snapshot must hold."""
    if FILE:
        with open(FILE, "rb") as f:
            return f.read(), FILE
    env = cron_env()
    if env.get("AFK_SNAPSHOT_BUCKET"):
        # EKS: the hub's own snapshots, as openbao/openbao's role through Pod
        # Identity, whose agent EKS hands the pod by its service account.
        bucket, prefix = env["AFK_SNAPSHOT_BUCKET"], env["AFK_SNAPSHOT_PREFIX"]
        labels, where, script = {}, f"s3://{bucket}", fetch_s3_script()
        fetch_env = {"AFK_SNAPSHOT_BUCKET": bucket, "AFK_SNAPSHOT_REGION": env["AFK_SNAPSHOT_REGION"],
                     "AFK_SNAPSHOT_PREFIX": prefix, "BLOB": BLOB or ""}
    else:
        account, container = env["AFK_SNAPSHOT_ACCOUNT"], env["AFK_SNAPSHOT_CONTAINER"]
        labels, where, script = {"azure.workload.identity/use": "true"}, f"{account}/{container}", FETCH_AZURE
        blob = BLOB
        if not blob:
            if not mark:
                raise SystemExit("✗ no moved mark read from the M5, so no snapshot of it is taken: nothing restored")
            blob = fresh_m5_snapshot(mark)
        fetch_env = {"ACCOUNT": account, "CONTAINER": container, "PREFIX": M5_PREFIX, "BLOB": blob}
    return fetch(labels, fetch_env, script, where)


def fetch(labels, env, script, where):
    """Run a fetch script in a pod as openbao/openbao: the bytes and their name."""
    pod = {
        "apiVersion": "v1", "kind": "Pod",
        "metadata": {"name": FETCH_POD, "namespace": NS, "labels": labels},
        "spec": {
            "serviceAccountName": "openbao",
            "automountServiceAccountToken": False,
            "restartPolicy": "Never",
            "activeDeadlineSeconds": 900,
            "securityContext": {"runAsUser": 65534, "runAsNonRoot": True, "seccompProfile": {"type": "RuntimeDefault"}},
            "containers": [{
                "name": "fetch", "image": FETCH_IMAGE, "command": ["sleep", "900"],
                "env": [{"name": k, "value": v} for k, v in env.items()],
                "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
                "resources": {"requests": {"cpu": "10m", "memory": "64Mi"}, "limits": {"memory": "512Mi"}},
            }],
        },
    }
    subprocess.run(["kubectl", "--context", CTX, "-n", NS, "delete", "pod", FETCH_POD, "--ignore-not-found", "--wait"], capture_output=True)
    kubectl("apply", "-f", "-", input=json.dumps(pod).encode())
    try:
        kubectl("-n", NS, "wait", "--for=condition=Ready", f"pod/{FETCH_POD}", "--timeout=180s")
        res = subprocess.run(["kubectl", "--context", CTX, "-n", NS, "exec", "-i", FETCH_POD, "--", "python3", "-I", "-"],
                             input=script.encode(), capture_output=True)
        if res.returncode != 0:
            raise SystemExit(f"✗ fetching the snapshot as openbao/openbao: {res.stderr.decode(errors='replace')[-400:]}")
        name = res.stderr.decode().strip().splitlines()[-1]
        return res.stdout, f"{where}/{name}"
    finally:
        subprocess.run(["kubectl", "--context", CTX, "-n", NS, "delete", "pod", FETCH_POD, "--ignore-not-found", "--wait=false"], capture_output=True)


class Unreachable(SystemExit):
    """No port-forward reached openbao-0 before the deadline."""


class Forward:
    """A port-forward to openbao-0, made again whenever it has exited, as
    kubectl's does on a connection the restarting pod refuses, or has
    stopped answering."""

    def __init__(self):
        self.proc, self.addr = None, None

    def start(self):
        self.close()
        port = cells.free_port()
        self.proc = subprocess.Popen(
            ["kubectl", "--context", CTX, "-n", NS, "port-forward", f"pod/{POD}", f"{port}:8200"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addr = f"{'https' if cells.TLS else 'http'}://127.0.0.1:{port}"

    def open(self, deadline=None):
        """seal-status through a forward that answers, by `deadline` (a
        time.monotonic(); a minute from now by default)."""
        deadline = deadline or time.monotonic() + 60
        tries = 0
        while True:
            if not self.proc or self.proc.poll() is not None or tries >= FORWARD_TRIES:
                self.start()
                tries = 0
            try:
                return status(self.addr)
            except (OSError, SystemExit):
                tries += 1
            if time.monotonic() >= deadline:
                raise Unreachable(f"✗ couldn't reach {POD} through a port-forward")
            time.sleep(1)

    def close(self):
        if self.proc:
            self.proc.terminate()
            self.proc.wait()
            self.proc = None


def status(addr):
    return cells.call(addr, "GET", "sys/seal-status")


def force_restore(addr, root, data):
    req = urllib.request.Request(f"{addr}/v1/sys/storage/raft/snapshot-force", data=data, method="POST",
                                 headers={"X-Vault-Token": root, "Content-Type": "application/octet-stream"})
    try:
        with urllib.request.urlopen(req, timeout=600, context=cells.TLS) as res:
            res.read()
    except urllib.error.HTTPError as e:
        raise SystemExit(f"✗ snapshot-force: HTTP {e.code} {e.read().decode(errors='replace')[:300]}") from None


def restored_already(addr, root):
    """Whether this store already holds a board, as a restore already finished
    leaves it: the M5's snapshot brings `jwt-board` (AFK-2005), as board.py
    does on a hub that never had one (AFK-5931), and the seal's shape can't
    say, since init.py's hub is 3 shares, threshold 2 as the rekey's is."""
    out = cells.call(addr, "GET", "sys/auth", root)
    return "jwt-board/" in (out.get("data") or out)


def refusal(s):
    ns = f" --namespace {NS}" if NS != "openbao" else ""
    return (f"✗ this OpenBao already holds a finished restore (the auth mount jwt-board, which the M5's "
            f"snapshot or board.py brings), on its {s.get('type')} seal with recovery {s.get('n')} share(s), threshold {s.get('t')}: "
            f"nothing restored, root token revoked. To roll back over it on purpose: python3 deploy/hub/openbao/restore.py "
            f"--context {CTX}{ns} --file openbao-{CTX}-before-<stamp>[-hub].snap --overwrite-restored")


def save_before(addr, root, state):
    """The hub's own snapshot, taken just before the restore: the rollback.
    Sealed by its barrier, so it opens only through the hub's Key Vault.
    Named by the run's time and the target's state, `hub` (its own store) or
    `restored` (a finished restore, overwritten on purpose), and never
    written over an earlier one."""
    req = urllib.request.Request(f"{addr}/v1/sys/storage/raft/snapshot", headers={"X-Vault-Token": root})
    with urllib.request.urlopen(req, timeout=600, context=cells.TLS) as res:
        data = res.read()
    path = f"openbao-{CTX}-before-{dt.datetime.now(dt.timezone.utc):%Y%m%dT%H%M%SZ}-{state}.snap"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    whose = "the restored" if state == "restored" else "the hub's own"
    print(f"✓ {whose} OpenBao saved to {path} ({len(data)} bytes), to roll back to with --file")
    return path


def resume_command():
    ns = f" --namespace {NS}" if NS != "openbao" else ""
    pod = f" --pod {POD}" if POD != "openbao-0" else ""
    typed = " --typed" if TYPED else ""
    return f"python3 deploy/hub/openbao/restore.py --context {CTX}{ns}{pod}{typed} --resume"


def restart(fwd, restored):
    """Started again, OpenBao reads its storage's seal against its config's.
    `restored` says whether this run's force-restore went in, for the last
    line where the pod doesn't answer in time."""
    fwd.close()
    uid = kubectl("-n", NS, "get", "pod", POD, "-o", "jsonpath={.metadata.uid}").decode()
    kubectl("-n", NS, "delete", "pod", POD, "--wait=true", "--timeout=180s")
    deadline = time.monotonic() + RESTART_DEADLINE
    went_in = ("the force-restore went in" if restored else
               "nothing was restored by this run (it found OpenBao sealed, as a restore leaves it)")

    def stuck(what):
        return (f"✗ {went_in}, but {POD} {what} within {RESTART_DEADLINE} s of its restart. "
                f"Once `kubectl --context {CTX} -n {NS} get pod {POD}` shows it Running, pick up with: {resume_command()}")

    while True:
        res = subprocess.run(["kubectl", "--context", CTX, "-n", NS, "get", "pod", POD, "-o",
                              "jsonpath={.metadata.uid} {.status.phase}"], capture_output=True, text=True)
        new_uid, _, phase = res.stdout.partition(" ")
        if res.returncode == 0 and new_uid and new_uid != uid and phase == "Running":
            break
        if time.monotonic() >= deadline:
            raise SystemExit(stuck("didn't run again"))
        time.sleep(1)
    # The Key Vault plugin is fetched and a seal read before it answers as itself.
    while True:
        try:
            s = fwd.open(deadline)
        except Unreachable:
            raise SystemExit(stuck("didn't answer sys/seal-status through a port-forward")) from None
        if s.get("migration") or not s.get("sealed") or time.monotonic() >= deadline:
            return s
        time.sleep(1)


def unseal_key():
    key = None if TYPED else rekey.keychain_key(KEYCHAIN_ITEM)
    if key:
        print(f"· the M5's unseal key, read from the Keychain's {KEYCHAIN_ITEM}")
        return key
    return getpass.getpass("The M5's OpenBao unseal key (\"afk OpenBao unseal key\" in the break-glass kit): ").strip()


def migrate(addr):
    """The M5's key, which is the recovery key once it has migrated the seal."""
    key = unseal_key()
    out = cells.call(addr, "PUT", "sys/unseal", body={"key": key, "migrate": True})
    if out.get("sealed"):
        raise SystemExit(f"✗ still sealed after the migrating unseal (progress {out.get('progress')}/{out.get('t')}): was it the M5's key?")
    print("✓ the seal migrated from the M5's Shamir key to this hub's Key Vault")
    return key


def wait_active(addr, seconds=120):
    """Unsealed is not yet active: until raft elects the node, writes answer 307."""
    for _ in range(seconds):
        try:
            with urllib.request.urlopen(f"{addr}/v1/sys/health", timeout=5, context=cells.TLS) as res:
                if res.status == 200:
                    print("✓ sys/health answers 200")
                    return
        except (urllib.error.HTTPError, OSError):
            pass
        time.sleep(1)
    raise SystemExit(f"✗ OpenBao didn't answer sys/health 200 within {seconds} s")


def arrangement(s, rekeyed):
    print(f"\nThe hub's OpenBao is unsealed by its {s['type']} seal, and nothing unseals it by hand.")
    print(f"Its recovery seal is {s['n']} share(s), threshold {s['t']}.")
    if rekeyed:
        print("Those are the keys printed above, \"afk hub OpenBao recovery keys\". The M5's unseal")
        print("key (the Keychain's afk-openbao-unseal, and \"afk OpenBao unseal key\" in the")
        print("break-glass kit) opens only the M5's own OpenBao now, and nothing of the hub's.")
    print(f"\nNext, before a cell dispatches: python3 deploy/hub/openbao/cells.py --context {CTX}\n")


def ended(s, what, migrated, rekeyed):
    """The run's last line, which the user pastes back as the step's evidence."""
    head = f"✓ restored {what}" if what else "✓ restore finished"
    seal = (f"seal migrated to {s['type']}" if migrated else
            f"seal already migrated to {s['type']}" if rekeyed else f"on its own {s['type']} seal, no migration")
    rk = "rekey verified" if rekeyed else "no rekey"
    return f"{head}: {seal}, {rk}; unsealed, not migrating, recovery {s['n']} share(s), threshold {s['t']}"


def main():
    refuse_the_m5()
    cells.TLS = cells.tls_context(NS)
    fwd = Forward()
    try:
        s = fwd.open()
        if not s.get("recovery_seal"):
            raise SystemExit(f"✗ this OpenBao is on a {s.get('type')} seal, as the M5's is, not an auto-unseal one: nothing done")
        if not s.get("initialized"):
            raise SystemExit("✗ this OpenBao has never been initialised: run init.py first")
        before = what = None
        if s.get("migration"):
            print("· already restored, and waiting on its seal migration: going on from there")
        elif not s.get("sealed") and (s.get("n"), s.get("t")) == (1, 1):
            print("· already restored, and its recovery seal still the M5's key alone: going on to the rekey")
        elif s.get("sealed"):
            print("· sealed, as a restore leaves it: starting it again")
            s = restart(fwd, restored=False)
        elif RESUME:
            print("· unsealed on its own seal, and --resume restores nothing: reading where it is")
        else:
            # The M5's mark before any root, so a refusal leaves nothing to revoke.
            mark = require_moved_mark() if takes_the_m5s() else None
            root = cells.generate_root(fwd.addr)
            try:
                restored = restored_already(fwd.addr, root)
                if restored and not OVERWRITE:
                    raise SystemExit(refusal(s))
                if restored:
                    print("· a finished restore, overwritten as --overwrite-restored asks")
                data, what = snapshot(mark)
                print(f"✓ took {what} ({len(data)} bytes)")
                before = save_before(fwd.addr, root, "restored" if restored else "hub")
                force_restore(fwd.addr, root, data)
            except BaseException:
                # Not restored (or refused), so the old store and this root still stand:
                # never leave a root token behind that nobody holds.
                # A refused upload can take the port-forward down with it.
                for attempt in (1, 2):
                    try:
                        cells.call(fwd.addr, "POST", "auth/token/revoke-self", root)
                        print("✓ root token revoked")
                        break
                    except (OSError, SystemExit) as e:
                        if attempt == 2:
                            print(f"✗ couldn't revoke the root token ({e}): revoke it before anything else", file=sys.stderr)
                        else:
                            fwd.open()
                raise
            del root, data
            print("✓ force-restored into", POD, "(its root token went with the old store)")
            s = restart(fwd, restored=True)
        key = None
        migrated = bool(s.get("migration"))
        if migrated:
            key = migrate(fwd.addr)
        elif s.get("sealed"):
            raise SystemExit(f"✗ {POD} is sealed and not migrating: check `kubectl --context {CTX} -n {NS} logs {POD}`")
        wait_active(fwd.addr)
        s = status(fwd.addr)
        if s.get("sealed") or s.get("migration") or not s.get("recovery_seal"):
            raise SystemExit(f"✗ not as expected after the restore: {json.dumps(s)}")
        rekeyed = False
        if key or (s.get("n"), s.get("t")) == (1, 1):
            rekey.rekey(fwd.addr, [key] if key else [unseal_key()], before=before or "the `before` snapshot this restore saved")
            del key
            rekeyed = True
            s = status(fwd.addr)
            if s.get("sealed") or s.get("migration"):
                raise SystemExit(f"✗ not as expected after the rekey: {json.dumps(s)}")
        arrangement(s, rekeyed)
        print(ended(s, what, migrated, rekeyed))
    finally:
        fwd.close()


if __name__ == "__main__":
    main()
