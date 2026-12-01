#!/usr/bin/env python3
"""
A hub's OpenBao snapshot, proved by restoring it into a throwaway OpenBao
beside openbao-0 (AFK-5551): the AWS rehearsal's item 6, and the drill of any
hub on EKS, whose snapshots are in its own bucket. A hub on AKS is refused
before anything is made, since restore.py's fetch there takes the M5's; a
hub on AKS proves its snapshots weekly by CronJob openbao-restore-check
instead (restore-check.yaml, AFK-5749).
A disposable OpenBao never keeps its recovery keys (init.py --disposable), so
restore.py, which needs two of them typed, can't run there; this never needs
them. Standard library only; kubectl reaches the cluster, as `--context` in
the kubeconfig KUBECONFIG names.

  python3 deploy/hub/openbao/restore-check.py --context <the hub's context> [--blob <name>]

In one run:
  1. reads openbao-0's image, security contexts and the seal it is configured
     with (its `seal` and `plugin` blocks, from the chart's ConfigMap
     openbao-config), and refuses a hub with no auto-unseal seal;
  2. starts the Pod openbao-restore-check in namespace openbao as service
     account openbao, so the cloud gives it openbao-0's seal key and bucket,
     with that seal, raft on an emptyDir, a listener on 127.0.0.1 alone and
     none of openbao-0's labels but Azure's workload identity's, which no
     Service or door selects on, so none reaches it;
  3. initialises it, holding its recovery keys not even in memory (counted and
     dropped) and its root token in this process's memory alone;
  4. takes the newest `<prefix><stamp>.snap` from the bucket the hub's
     snapshot CronJob writes to (or the object `--blob` names), as restore.py
     does, in a pod running as openbao/openbao;
  5. force-restores it into the throwaway, which opens the snapshot's keyring
     through the same seal key: a snapshot the seal can't open is refused here;
  6. reads only sys/seal-status and sys/health: unsealed, active, and the
     throwaway's own root token refused, since the restore replaced its token
     store with the snapshot's. Where the restore leaves it sealed, the
     container is started again in the same Pod, whose emptyDir it keeps, and
     unseals through the seal key;
  7. deletes the Pod and its ConfigMap, on every path.

openbao-0, its claim and the snapshots are only read: the run checks that
openbao-0's uid and restart count are the same at the end as at the start.
The last line is the step's evidence.
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Beside this file, which `python3 -I` leaves off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cells  # noqa: E402  beside this file: its calls and free port
import restore  # noqa: E402  beside this file: its snapshot fetch, force-restore and health wait
from restore_check_job import throwaway_config  # noqa: E402  beside this file: the weekly check's config, shared

CTX = cells.CTX
NS = "openbao"
HUB_POD = "openbao-0"
POD = "openbao-restore-check"
# The chart's ConfigMap, and the key its standalone config is under.
HUB_CONFIG = ("openbao-config", "extraconfig-from-values.hcl")
DEADLINE = 300


def kubectl(*args, input=None, check=True):
    res = subprocess.run(["kubectl", "--context", CTX, *args], input=input, capture_output=True)
    if check and res.returncode != 0:
        raise SystemExit(f"✗ kubectl {' '.join(args[:4])}: {res.stderr.decode(errors='replace').strip()[-400:]}")
    return res.stdout.decode()


def hub_pod():
    return json.loads(kubectl("-n", NS, "get", "pod", HUB_POD, "-o", "json"))


def marks(pod):
    """What says openbao-0 was left alone: its uid and its restarts."""
    return pod["metadata"]["uid"], sum(c.get("restartCount", 0) for c in pod.get("status", {}).get("containerStatuses", []))


def pod_spec(hub, labels):
    spec, c = hub["spec"], hub["spec"]["containers"][0]
    return {
        "apiVersion": "v1", "kind": "Pod",
        "metadata": {"name": POD, "namespace": NS, "labels": {"app.kubernetes.io/name": POD, **labels}},
        "spec": {
            "serviceAccountName": "openbao",
            "restartPolicy": "Always",
            "activeDeadlineSeconds": 3600,
            "securityContext": spec.get("securityContext", {}),
            "containers": [{
                "name": "openbao", "image": c["image"],
                "command": ["bao", "server", "-config=/openbao/restore-check/config.hcl"],
                "securityContext": c.get("securityContext", {}),
                "resources": c.get("resources", {}),
                "volumeMounts": [{"name": "data", "mountPath": "/openbao/data"},
                                 {"name": "config", "mountPath": "/openbao/restore-check"}],
            }],
            "volumes": [{"name": "data", "emptyDir": {}}, {"name": "config", "configMap": {"name": POD}}],
        },
    }


def health(addr):
    try:
        with urllib.request.urlopen(f"{addr}/v1/sys/health", timeout=5) as res:
            return res.status
    except urllib.error.HTTPError as e:
        return e.code


def refused(addr, token):
    """Whether the throwaway refuses `token`: true once the restore replaced
    its token store."""
    try:
        cells.call(addr, "GET", "auth/token/lookup-self", token)
    except SystemExit as e:
        return "HTTP 403" in str(e)
    return False


def remove():
    kubectl("-n", NS, "delete", "pod", POD, "--ignore-not-found", "--wait=true", "--timeout=180s", check=False)
    kubectl("-n", NS, "delete", "configmap", POD, "--ignore-not-found", check=False)
    left = kubectl("-n", NS, "get", "pod,configmap", "-o", "name", check=False).split()
    return not any(n.endswith(f"/{POD}") for n in left)


def wait_unsealed(fwd, deadline):
    while True:
        try:
            s = fwd.open(deadline)
        except restore.Unreachable:
            raise SystemExit(f"✗ {POD} didn't answer sys/seal-status within {DEADLINE} s") from None
        if s.get("initialized") and not s.get("sealed"):
            return s
        if time.monotonic() >= deadline:
            raise SystemExit(f"✗ {POD} is still sealed {DEADLINE} s on: {json.dumps(s)}")
        time.sleep(2)


def main():
    if not os.environ.get("KUBECONFIG"):
        raise SystemExit("✗ KUBECONFIG names no kubeconfig: name the one with --context in it")
    if not restore.cron_env().get("AFK_SNAPSHOT_BUCKET"):
        raise SystemExit("✗ this hub's openbao-snapshot CronJob names no S3 bucket, so it isn't a hub on EKS: "
                         "its snapshots are fetched only by restore.py, as the M5's: nothing done")
    hub = hub_pod()
    before = marks(hub)
    hub_hcl = json.loads(kubectl("-n", NS, "get", "configmap", HUB_CONFIG[0], "-o", "json"))["data"][HUB_CONFIG[1]]
    config = throwaway_config(hub_hcl, POD)
    # Azure's workload identity is by label; EKS Pod Identity by service account.
    labels = {k: v for k, v in hub["metadata"].get("labels", {}).items() if k == "azure.workload.identity/use"}
    restore.cells.TLS = cells.TLS = None
    restore.POD, restore.NS = POD, NS
    fwd = restore.Forward()
    root = None
    try:
        if not remove():
            raise SystemExit(f"✗ an earlier {POD} is still there: nothing done")
        cm = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": POD, "namespace": NS}, "data": {"config.hcl": config}}
        kubectl("apply", "-f", "-", input=json.dumps(cm).encode())
        kubectl("apply", "-f", "-", input=json.dumps(pod_spec(hub, labels)).encode())
        kubectl("-n", NS, "wait", "--for=jsonpath={.status.phase}=Running", f"pod/{POD}", "--timeout=180s")
        deadline = time.monotonic() + DEADLINE
        s = fwd.open(deadline)
        if s.get("initialized"):
            raise SystemExit(f"✗ {POD} is already initialised, so it isn't this run's: nothing restored")
        out = cells.call(fwd.addr, "PUT", "sys/init", body={"recovery_shares": 1, "recovery_threshold": 1})
        root = out.get("root_token")
        del out
        if not root:
            raise SystemExit(f"✗ {POD}'s init answered in a shape this script doesn't know: nothing kept, nothing restored")
        print(f"✓ {POD} initialised; its recovery key was dropped unseen and its root token is held in memory alone")
        s = wait_unsealed(fwd, deadline)
        seal = s.get("type")
        print(f"✓ {POD} unsealed by its {seal} seal, {HUB_POD}'s")
        restore.wait_active(fwd.addr)
        data, what = restore.snapshot()
        print(f"✓ took {what} ({len(data)} bytes)")
        restore.force_restore(fwd.addr, root, data)
        size = len(data)
        del data
        print(f"✓ force-restored into {POD}")
        deadline = time.monotonic() + DEADLINE
        s = fwd.open(deadline)
        if s.get("sealed"):
            # Started again in the same Pod, so its emptyDir stays.
            fwd.close()
            print(f"· {POD} sealed after the restore: starting its container again")
            subprocess.run(["kubectl", "--context", CTX, "-n", NS, "exec", POD, "--", "kill", "1"], capture_output=True)
            s = wait_unsealed(fwd, deadline)
        restore.wait_active(fwd.addr)
        s = restore.status(fwd.addr)
        code = health(fwd.addr)
        if s.get("sealed") or code != 200:
            raise SystemExit(f"✗ not as expected after the restore: sys/health {code}, {json.dumps(s)}")
        if not refused(fwd.addr, root):
            raise SystemExit(f"✗ {POD} still takes its own root token, so the restore didn't replace its store")
        root = None
        print(f"✓ {POD}'s own root token refused: its store is the snapshot's")
    finally:
        if root:
            try:
                cells.call(fwd.addr, "POST", "auth/token/revoke-self", root)
            except (OSError, SystemExit):
                pass
            root = None
        fwd.close()
        gone = remove()
        print(f"✓ {POD} and its ConfigMap removed" if gone else f"✗ {POD} is still there: kubectl --context {CTX} -n {NS} delete pod,configmap {POD}")
    after = marks(hub_pod())
    if after != before:
        raise SystemExit(f"✗ {HUB_POD} changed during the run (uid, restarts {before} → {after})")
    if not gone:
        raise SystemExit(1)
    print(f"✓ restored {what} ({size} bytes) into a throwaway OpenBao: unsealed by its {seal} seal, "
          f"sys/health 200, its own token gone with its store; {HUB_POD} untouched (uid, {before[1]} restarts), throwaway removed")


if __name__ == "__main__":
    main()
