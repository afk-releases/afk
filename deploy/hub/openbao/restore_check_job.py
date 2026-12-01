#!/usr/bin/env python3
"""
A hub's weekly OpenBao restore check (AFK-5749), run by CronJob
openbao-restore-check (restore-check.yaml) as openbao/openbao, the service
account the hub's seal key is federated to: the Security lead's ruling there,
which keeps every subject that can unwrap the seal as it was. Its pod runs a
throwaway OpenBao as a native sidecar on 127.0.0.1 alone, raft on an
emptyDir, with openbao-0's seal and KMS plugin; nothing reaches it but this
script, in the same pod.

  restore_check_job.py config <the hub's config> <the throwaway's config>
  restore_check_job.py check

`config`, the pod's first init container: the throwaway's config, from the
chart's ConfigMap openbao-config as the pod mounts it: openbao-0's seal and
plugin blocks, nothing else of the hub's.

`check`, the pod's container, once the sidecar answers:
  1. initialises the throwaway, dropping its recovery key unread and holding
     its root token in this process's memory alone;
  2. waits for it to unseal through the hub's seal and go active;
  3. takes the newest `<prefix><stamp>.snap` from the backup store, as
     snapshot.py names them, through the same workload identity;
  4. force-restores it, which opens the snapshot's keyring through the seal
     key: a snapshot the seal can't open is refused here;
  5. reads only sys/seal-status and sys/health: unsealed, active, and the
     throwaway's own root token refused, since the restore replaced its token
     store with the snapshot's.
It prints status lines alone, never a key, a token or a value, and exits 0
only where all of that held. Its exit ends the sidecar, and the Job's pod
goes with its emptyDir soon after (ttlSecondsAfterFinished).
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

ADDR = "http://127.0.0.1:8200"
# Each wait's bound: twice the 300 s restore.py gives openbao-0, from its
# start, to fetch the KMS plugin, read its seal and answer (RESTART_DEADLINE).
# The AWS rehearsal's whole check took 25 s (AFK-5551).
DEADLINE = 600


def blocks(hcl, kind):
    """Each top-level `kind "..." { ... }` block of an HCL config, whole."""
    found = []
    for m in re.finditer(rf'(?m)^{kind}\b[^{{\n]*\{{', hcl):
        depth, i = 0, m.start()
        for i in range(m.end() - 1, len(hcl)):
            depth += {"{": 1, "}": -1}.get(hcl[i], 0)
            if depth == 0:
                break
        found.append(hcl[m.start():i + 1])
    return found


def throwaway_config(hub_hcl, node_id):
    """The throwaway's config: the hub's seal and its plugin, nothing else of
    the hub's, and a listener on 127.0.0.1 alone."""
    seals = blocks(hub_hcl, "seal")
    if len(seals) != 1:
        raise SystemExit(f"✗ the hub's config names {len(seals)} seal blocks, not one auto-unseal seal: nothing done")
    plugins = blocks(hub_hcl, "plugin")
    return "\n".join([
        "ui = false",
        "disable_mlock = true",
        'listener "tcp" {\n  address = "127.0.0.1:8200"\n  cluster_address = "127.0.0.1:8201"\n  tls_disable = true\n}',
        f'storage "raft" {{\n  path = "/openbao/data"\n  node_id = "{node_id}"\n}}',
        'plugin_directory = "/openbao/data/plugins"',
        "plugin_auto_download = true",
        *plugins,
        seals[0],
        'api_addr = "http://127.0.0.1:8200"',
        'cluster_addr = "https://127.0.0.1:8201"',
        "",
    ])


def bao(method, path, token=None, body=None, data=None):
    """One call to the throwaway: its JSON, or (code, nothing) on an HTTP error."""
    headers = {"X-Vault-Token": token} if token else {}
    if data is not None:
        headers["Content-Type"] = "application/octet-stream"
    req = urllib.request.Request(f"{ADDR}/v1/{path}", method=method, headers=headers,
                                 data=data if data is not None else json.dumps(body).encode() if body is not None else None)
    try:
        # A call's bound, DEADLINE: the longest is snapshot-force, the whole snapshot sent.
        with urllib.request.urlopen(req, timeout=DEADLINE) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, None


def seal_status(deadline):
    """sys/seal-status, once the sidecar answers it."""
    while True:
        try:
            code, s = bao("GET", "sys/seal-status")
            if code == 200:
                return s
        except OSError:
            pass
        if time.monotonic() >= deadline:
            raise SystemExit(f"✗ the throwaway didn't answer sys/seal-status within {DEADLINE} s")
        time.sleep(2)


def unsealed(deadline):
    while True:
        s = seal_status(deadline)
        if s.get("initialized") and not s.get("sealed"):
            return s
        if time.monotonic() >= deadline:
            raise SystemExit(f"✗ the throwaway is still sealed {DEADLINE} s on: initialized {s.get('initialized')}, sealed {s.get('sealed')}")
        time.sleep(2)


def active(deadline):
    """Unsealed is not yet active: until raft elects the node, sys/health isn't 200."""
    while True:
        try:
            code, _ = bao("GET", "sys/health")
            if code == 200:
                return
        except OSError:
            pass
        if time.monotonic() >= deadline:
            raise SystemExit(f"✗ the throwaway's sys/health wasn't 200 within {DEADLINE} s")
        time.sleep(1)


def newest_snapshot():
    """The newest snapshot the hub's CronJob uploaded, as (name, bytes)."""
    sys.path.insert(0, os.environ.get("AFK_SNAPSHOT_SCRIPT_DIR", "/opt/snapshot"))
    import snapshot  # noqa: PLC0415  snapshot.py, mounted beside this: its names, token and calls
    token = snapshot.storage_token()
    names, marker = [], ""
    while True:
        q = f"restype=container&comp=list&prefix={urllib.parse.quote(snapshot.PREFIX)}" + (f"&marker={urllib.parse.quote(marker)}" if marker else "")
        root = ET.fromstring(snapshot.azure(token, "GET", query=q))
        names += [e.text for e in root.iter("Name") if snapshot.SNAPSHOT_NAME.match(e.text or "")]
        marker = root.findtext("NextMarker") or ""
        if not marker:
            break
    if not names:
        raise SystemExit(f"✗ no {snapshot.PREFIX}<stamp>.snap in {snapshot.ACCOUNT}/{snapshot.CONTAINER}")
    name = max(names)
    return f"{snapshot.ACCOUNT}/{snapshot.CONTAINER}/{name}", snapshot.azure(token, "GET", name)


def check():
    deadline = time.monotonic() + DEADLINE
    s = seal_status(deadline)
    if s.get("initialized"):
        raise SystemExit("✗ the throwaway is already initialised, so it isn't this run's: nothing restored")
    code, out = bao("PUT", "sys/init", body={"recovery_shares": 1, "recovery_threshold": 1})
    root = (out or {}).get("root_token")
    del out
    if code != 200 or not root:
        raise SystemExit(f"✗ sys/init answered {code}: nothing kept, nothing restored")
    print("✓ initialised; its recovery key was dropped unread and its root token is held in memory alone", flush=True)
    seal = unsealed(deadline).get("type")
    active(deadline)
    print(f"✓ unsealed by its {seal} seal, the hub's", flush=True)
    what, data = newest_snapshot()
    size = len(data)
    print(f"✓ took {what} ({size} bytes)", flush=True)
    code, _ = bao("POST", "sys/storage/raft/snapshot-force", token=root, data=data)
    del data
    if code not in (200, 204):
        raise SystemExit(f"✗ snapshot-force answered {code}: the hub's seal didn't open {what}")
    print("✓ force-restored", flush=True)
    deadline = time.monotonic() + DEADLINE
    s = unsealed(deadline)
    active(deadline)
    code, _ = bao("GET", "sys/health")
    if code != 200:
        raise SystemExit(f"✗ sys/health answered {code} after the restore")
    code, _ = bao("GET", "auth/token/lookup-self", token=root)
    root = None
    if code != 403:
        raise SystemExit(f"✗ the throwaway's own root token answered {code}, not 403, so the restore didn't replace its store")
    print(f"✓ restored {what} ({size} bytes) into a throwaway OpenBao: initialized {s.get('initialized')}, "
          f"sealed {s.get('sealed')} on its {seal} seal, sys/health 200, its own token gone with its store", flush=True)


def main(argv):
    if argv[1:2] == ["config"] and len(argv) == 4:
        with open(argv[2]) as f:
            config = throwaway_config(f.read(), "openbao-restore-check")
        with open(argv[3], "w") as f:
            f.write(config)
        print("✓ the throwaway's config: the hub's seal and plugin, a listener on 127.0.0.1", flush=True)
    elif argv[1:] == ["check"]:
        check()
    else:
        raise SystemExit(f"usage: {argv[0]} config <the hub's config> <the throwaway's config> | check")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001  a status line, never a traceback with a request in it
        print(f"✗ {type(e).__name__}: {str(e)[:300]}", file=sys.stderr)
        sys.exit(1)
