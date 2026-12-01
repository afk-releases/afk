#!/usr/bin/env python3
"""
A hub's OpenBao, for the installation's move (AFK-2636): the Admin's command,
run by deploy/hub/export.sh --new-keys and deploy/hub/import.sh, never a
session's, since it takes OpenBao's recovery keys and holds a root token for
its length. Standard library only; kubectl reaches the cluster.

  python3 deploy/hub/openbao/move.py --context <the hub's context> new-keys
  python3 deploy/hub/openbao/move.py --context <the hub's context> restore --import-pod <import pod>

new-keys, in one process:
  1. port-forwards to openbao-0 and generates a root token from the recovery
     keys, typed and never echoed (cells.py's generate_root);
  2. re-applies init.py's configuration: the KV mount export/, which only
     the Kubernetes auth role `export` reads (afk/afk-export's), and which
     afk's server's policy for afk/ never reaches;
  3. on a static seal, copies the seal's key from the Secret openbao-seal into
     export/seal, so the export carries it without any right over Secrets.
     It goes from kubectl to OpenBao in this process's memory alone;
  4. has afk's server pod make the hub's signing pair (seed/move-archive.mjs
     signing-key, OpenSSL 3's Ed25519, which a Mac's LibreSSL lacks): its
     private half goes straight into OpenBao at export/signing, and only
     its public half comes back, printed here as one line. It refuses where
     OpenBao already holds one;
  5. revokes the root token.

Where AFK_MOVE_RECOVERY_KEYS names a file, the recovery keys are read from
it, one a line, rather than typed: how afk runs the move between a holder's
full copies (AFK-10068), with the keys a copy's install handed it sealed.

restore, for an import: generates a root token on the new hub's OpenBao from
its recovery keys, and has the import pod force-restore the archive's raft
snapshot (seed/move-archive.mjs bao-restore), the token passed on its stdin.
The restore replaces OpenBao's whole store, that token with it.
"""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cells  # noqa: E402  beside this file: its kubectl, its calls, its generate_root
import init  # noqa: E402  its configuration, with the role `export`

CTX = cells.CTX
KUBE = cells.KUBE
COMMAND = next((a for a in sys.argv[1:] if a in ("new-keys", "restore")), None) or sys.exit(
    "usage: move.py --context <the hub's context> new-keys | restore --import-pod <import pod>")
# The import pod; --pod stays cells.py's, OpenBao's own pod.
IMPORT_POD = cells.arg("--import-pod")
SNAPSHOT = cells.arg("--snapshot", "/work/stage/openbao/raft.snap")
# Where pods in the cluster reach OpenBao, and the CA afk's images mount.
IN_CLUSTER = "openbao.openbao.svc.cluster.local:8200"
IN_CLUSTER_CA = "/etc/afk-internal-ca/ca.crt"


def kubectl(*args, stdin=None, check=True):
    return subprocess.run(["kubectl", *KUBE, "--context", CTX, *args], input=stdin, capture_output=True, text=True, check=check)


def in_cluster():
    """What a pod's seed/move-archive.mjs reaches OpenBao with: its address, and the CA where it serves TLS."""
    return {"addr": f"{'https' if cells.TLS else 'http'}://{IN_CLUSTER}", **({"ca": IN_CLUSTER_CA} if cells.TLS else {})}


def seal_copy(addr, root):
    """The static seal's key into export/seal, where it differs; nothing on a seal of another kind."""
    got = kubectl("-n", "openbao", "get", "secret", "openbao-seal", "-o", "jsonpath={.data.key}", check=False)
    if got.returncode != 0 or not got.stdout:
        print("· no Secret openbao-seal: OpenBao isn't on a static seal, so the export carries no seal key")
        return
    import base64
    key = base64.b64decode(got.stdout).decode()
    held = cells.call(addr, "GET", "export/data/seal", root, ok404=True)
    if (held or {}).get("data", {}).get("data", {}).get("key") != key:
        cells.call(addr, "POST", "export/data/seal", root, {"data": {"key": key}})
        print("✓ the static seal's key copied to export/seal")
    else:
        print("✓ export/seal already holds the static seal's key")
    del key


def signing_key(root):
    run = kubectl("-n", "afk", "exec", "-i", "deploy/afk-hub", "-c", "afk", "--", "node", "seed/move-archive.mjs", "signing-key",
                  stdin=json.dumps({**in_cluster(), "token": root}), check=False)
    if run.returncode != 0:
        raise SystemExit(f"✗ the signing key wasn't made: {run.stderr.strip()[-300:]}")
    return run.stdout.strip()


def restore(root):
    run = kubectl("-n", "afk", "exec", "-i", IMPORT_POD, "-c", "move", "--", "node", "seed/move-archive.mjs", "bao-restore", "--snapshot", SNAPSHOT,
                  stdin=json.dumps({**in_cluster(), "token": root}), check=False)
    if run.returncode != 0:
        raise SystemExit(f"✗ the snapshot wasn't restored: {run.stderr.strip()[-300:]}")
    print("✓ OpenBao force-restored from the archive's snapshot (the root token went with the old store)")


def recovery_keys():
    """The recovery keys from the file AFK_MOVE_RECOVERY_KEYS names, one a line, where afk runs the move
    for a full copy's holder (AFK-10068); None, so they are typed, otherwise."""
    at = os.environ.get("AFK_MOVE_RECOVERY_KEYS")
    if not at:
        return None
    with open(at) as f:
        return [line.strip() for line in f if line.strip()]


def main():
    if COMMAND == "restore" and not IMPORT_POD:
        raise SystemExit("restore needs --import-pod <import pod>")
    cells.TLS = cells.tls_context()
    init.TLS = cells.TLS
    port = cells.free_port()
    fwd = subprocess.Popen(
        ["kubectl", *KUBE, "--context", CTX, "-n", "openbao", "port-forward", f"pod/{cells.POD}", f"{port}:8200"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    addr = f"{'https' if cells.TLS else 'http'}://127.0.0.1:{port}"
    try:
        for _ in range(30):
            try:
                cells.call(addr, "GET", "sys/seal-status")
                break
            except (OSError, SystemExit):
                time.sleep(1)
        else:
            raise SystemExit(f"✗ couldn't reach {cells.POD} through a port-forward")
        root = cells.generate_root(addr, recovery_keys())
        restored = False
        try:
            if COMMAND == "new-keys":
                init.configure(addr, root, cells.call)
                seal_copy(addr, root)
                public = signing_key(root)
                print("\nThe hub's signing key's public half. Keep it in your password manager beside")
                print("the archive key, and set it as export.signingKey in the hub's values:\n")
                print(f"  {public}\n", flush=True)
            else:
                restore(root)
                restored = True
        finally:
            if not restored:
                cells.call(addr, "POST", "auth/token/revoke-self", root)
                print("✓ root token revoked")
            del root
    finally:
        fwd.terminate()


if __name__ == "__main__":
    main()
