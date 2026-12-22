#!/usr/bin/env python3
"""
A hub's OpenBao, initialised once (AFK-810): the user's command, never a
session's, since it is the one moment OpenBao's recovery keys and a root token
exist in the clear. Standard library only; kubectl reaches the cluster.

  python3 deploy/hub/openbao/init.py --context <the hub's context> [--pod openbao-0]
      [--kubeconfig <file>] [--disposable]

In one process:
  1. port-forwards to openbao-0 and checks it has never been initialised;
  2. initialises it with 3 recovery key shares, threshold 2. It unseals itself
     through the AFK's Key Vault, so the recovery keys are only for a root
     token or a seal migration: they are printed here, once, for the user's
     password manager, and nowhere else;
  3. configures, with the root token: the KV mounts afk uses (afk/, working/,
     environment/, delivery/) and Kubernetes auth, whose role `snapshot` lets
     openbao/openbao take the nightly raft snapshot (snapshot.yaml), and whose
     role `export` lets afk/afk-export read what the installation's export
     carries (AFK-2636);
  4. revokes the root token.

A new root token later comes only from the recovery keys (`bao operator
generate-root`), so it is the user's too.

With --disposable, for an OpenBao that comes down with its cluster (AFK-2146's
AWS rehearsal), a session's own command: the recovery keys and the root token
are held in this process's memory alone, never printed or written, and the
keys are dropped as soon as the answer is read. With the root token it also
does cells.py's set-up for the hub's cells (its JWT auth, roles and policies),
so nothing ever needs a root token again, then revokes it. No copy of either
exists afterwards: the OpenBao unseals itself through its KMS key, and goes
with the cluster. It reads the cells key from afk's server before
initialising, since init is the one step that can't be taken back: where the
server isn't running yet, it stops having done nothing, naming its pods' state,
so a re-run once it is up is all that's needed (AFK-7133). --kubeconfig names
the kubeconfig every kubectl call uses.
"""
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

CTX = sys.argv[sys.argv.index("--context") + 1] if "--context" in sys.argv else sys.exit("--context <the hub's kube context> is required")
# The kubeconfig every kubectl call names, where one is given: a session's
# own file for a cluster it reaches as its operator role (AFK-2146).
KUBE = ["--kubeconfig", sys.argv[sys.argv.index("--kubeconfig") + 1]] if "--kubeconfig" in sys.argv else []
DISPOSABLE = "--disposable" in sys.argv
# A throwaway instance to rehearse against; the hub's is openbao-0.
POD = sys.argv[sys.argv.index("--pod") + 1] if "--pod" in sys.argv else "openbao-0"

KV_MOUNTS = {
    "afk": "afk's own secrets: read by afk's server",
    "working": "working secrets: read by a session, for its product and job",
    "environment": "integration and demo workloads' secrets, never sessions'",
    "delivery": "delivery actions' secrets",
    # Its own mount, so no policy that reads afk/ (afk's server's) reaches it.
    "export": "the installation's export (AFK-2636): the hub's signing key and a static seal's copy, read by role export alone",
}
SNAPSHOT_POLICY = 'path "sys/storage/raft/snapshot" { capabilities = ["read"] }\n'
# The installation's export (AFK-2636, the hub chart's export.yaml): a raft
# snapshot, and the hub's signing key and the static seal's copy, which
# deploy/hub/openbao/move.py puts on the mount export/. Nothing else.
EXPORT_POLICY = (
    'path "sys/storage/raft/snapshot" { capabilities = ["read", "sudo"] }\n'
    'path "export/data/signing" { capabilities = ["read"] }\n'
    'path "export/data/seal" { capabilities = ["read"] }\n'
)


def tls_context():
    """The hub's internal CA (AFK-1063), from its published ConfigMap: OpenBao
    serves TLS only, and its certificate names 127.0.0.1 for this port-forward.
    None where it has none, as a throwaway instance to rehearse against."""
    ca = subprocess.run(
        ["kubectl", *KUBE, "--context", CTX, "-n", "openbao", "get", "configmap", "afk-internal-ca", "-o", "jsonpath={.data.ca\\.crt}"],
        capture_output=True, text=True,
    ).stdout
    return ssl.create_default_context(cadata=ca) if "BEGIN CERTIFICATE" in ca else None


TLS = None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Unfollowed(urllib.request.HTTPRedirectHandler):
    """A redirect comes back as the HTTPError it is: a standby's 307 points at
    the active node's cluster address, which a port-forward never reaches."""

    def redirect_request(self, *args, **kwargs):
        return None


def opener(tls):
    return urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls), Unfollowed)


def not_active(code, said):
    """OpenBao's answer while its node leads by Raft but its core isn't active
    yet (AFK-10817): a 307 to the active address, or a 500 or 503 saying it
    isn't active, is standby, or its storage is still read-only."""
    return code == 307 or (code in (500, 503) and any(w in said for w in ("not active", "standby", "readonly")))


def call(addr, method, path, token=None, body=None):
    for _ in range(60):
        req = urllib.request.Request(
            f"{addr}/v1/{path}", method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"X-Vault-Token": token} if token else {},
        )
        try:
            with opener(TLS).open(req, timeout=60) as res:
                data = res.read()
        except urllib.error.HTTPError as e:
            code, said = e.code, e.read().decode(errors="replace")
            if not_active(code, said):
                time.sleep(2)
                continue
            raise SystemExit(f"✗ {method} {path}: HTTP {code} {said[:300]}") from None
        return json.loads(data or b"{}")
    raise SystemExit(f"✗ {method} {path}: HTTP {code} {said[:300]}, still after 2 minutes")


def configure(addr, root, call=call):
    """The KV mounts and Kubernetes auth's roles `snapshot` and `export`. Run again by
    cells.py, with its own `call`: a restore of another OpenBao's snapshot (the
    M5's, at the cutover) replaces all of this, and the M5's `snapshot` role
    binds its own account, not openbao/openbao, so the nightly snapshot would
    stop (AFK-1935)."""
    mounts = call(addr, "GET", "sys/mounts", root)
    for name, desc in KV_MOUNTS.items():
        if f"{name}/" not in mounts:
            call(addr, "POST", f"sys/mounts/{name}", root, {"type": "kv", "options": {"version": "2"}, "description": desc})
    auths = call(addr, "GET", "sys/auth", root)
    if "kubernetes/" not in auths:
        call(addr, "POST", "sys/auth/kubernetes", root, {"type": "kubernetes", "description": "the hub's own workloads"})
    call(addr, "POST", "auth/kubernetes/config", root, {"kubernetes_host": "https://kubernetes.default.svc:443"})
    call(addr, "PUT", "sys/policies/acl/snapshot", root, {"policy": SNAPSHOT_POLICY})
    call(addr, "POST", "auth/kubernetes/role/snapshot", root, {
        "bound_service_account_names": ["openbao"],
        "bound_service_account_namespaces": ["openbao"],
        "audience": "openbao",
        "token_policies": ["snapshot"],
        "token_ttl": "10m",
    })
    call(addr, "PUT", "sys/policies/acl/export", root, {"policy": EXPORT_POLICY})
    call(addr, "POST", "auth/kubernetes/role/export", root, {
        "bound_service_account_names": ["afk-export"],
        "bound_service_account_namespaces": ["afk"],
        "audience": "openbao",
        "token_policies": ["export"],
        "token_ttl": "30m",
    })
    print("✓ configured: KV mounts afk/, working/, environment/, delivery/, export/; Kubernetes auth roles snapshot and export")


def hub_pods():
    """Each afk-hub pod's phase and why its containers wait, for a key that
    couldn't be read: a line, never a failure of its own."""
    r = subprocess.run(
        ["kubectl", *KUBE, "--context", CTX, "-n", "afk", "get", "pods", "-l", "app=afk-hub", "-o",
         "jsonpath={range .items[*]}{.metadata.name} {.status.phase} {.status.containerStatuses[*].state.waiting.reason}{\"\\n\"}{end}"],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        return f"its pods couldn't be read: {r.stderr.strip()[:300]}"
    pods = [line.strip() for line in r.stdout.splitlines() if line.strip()]
    return "; ".join(pods) if pods else "no afk-hub pod in namespace afk"


def cells_key():
    """cells.py and its key, read from afk's server before sys/init with
    --disposable (AFK-7133); nothing without it."""
    if not DISPOSABLE:
        return None, None
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import cells  # noqa: E402  beside this file, as cells.py imports this one
    try:
        return cells, cells.public_key()
    except SystemExit as e:
        raise SystemExit(f"{e.code}\n  afk-hub: {hub_pods()}\n✗ OpenBao not initialised: nothing done; run this again once afk's server is running") from None


def main():
    global TLS
    TLS = tls_context()
    port = free_port()
    fwd = subprocess.Popen(
        ["kubectl", *KUBE, "--context", CTX, "-n", "openbao", "port-forward", f"pod/{POD}", f"{port}:8200"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    addr = f"{'https' if TLS else 'http'}://127.0.0.1:{port}"
    try:
        for _ in range(30):
            try:
                status = call(addr, "GET", "sys/seal-status")
                break
            except (OSError, SystemExit):
                time.sleep(1)
        else:
            raise SystemExit(f"✗ couldn't reach {POD} through a port-forward")
        if status.get("initialized"):
            raise SystemExit("✗ this OpenBao is already initialised: nothing done")
        cells, pem = cells_key()
        out = call(addr, "PUT", "sys/init", body={"recovery_shares": 3, "recovery_threshold": 2})
        # Shown before anything else can fail: this response is the only copy.
        # OpenBao names them recovery_keys_base64 (and recovery_keys, in hex);
        # on 13 Oct 2026 a wrong name here lost an init's keys.
        keys = out.get("recovery_keys_base64") or out.get("recovery_keys") or []
        root = out.get("root_token")
        if DISPOSABLE:
            # Read, counted and dropped: nothing of the answer is shown or kept.
            shaped = len(keys) == 3 and bool(root)
            del out, keys
            if not shaped:
                raise SystemExit("✗ OpenBao's init answered in a shape this script doesn't know, and nothing of it was kept: this disposable OpenBao must be wiped and initialised again")
            print("✓ initialised; its recovery keys were dropped unseen and the root token is held in memory alone")
        elif len(keys) != 3 or not root:
            print("\n✗ OpenBao's init answered in a shape this script doesn't know. Its whole")
            print("answer follows, the only copy: keep it in your password manager, then wipe")
            print("and initialise again.\n")
            print(json.dumps(out, indent=2), flush=True)
            raise SystemExit(1)
        else:
            print("\nOpenBao's recovery keys. Put all three in your password manager now, as")
            print("\"afk hub OpenBao recovery keys\"; any two make a root token. They are not")
            print("stored anywhere else, and this is the only time they are shown:\n")
            for i, key in enumerate(keys, 1):
                print(f"  {i}. {key}")
            print(flush=True)
            del out, keys
        # Unsealed is not yet active: Raft elects its leader a moment later,
        # and a write before that is refused ("local node not active",
        # AFK-6901), so it waits for the node to lead too.
        for _ in range(60):
            if not call(addr, "GET", "sys/seal-status").get("sealed"):
                leader = call(addr, "GET", "sys/leader")
                if leader.get("is_self") or not leader.get("ha_enabled"):
                    break
            time.sleep(1)
        else:
            raise SystemExit("✗ initialised, but it hasn't unsealed through its seal key and become active: the root token is NOT revoked yet; check `kubectl -n openbao logs openbao-0`")
        print("✓ initialised, and unsealed through its seal key")
        try:
            configure(addr, root)
            if DISPOSABLE:
                # cells.py's set-up, with this run's root token, so a
                # disposable OpenBao never needs one again.
                cells.TLS = TLS
                cells.configure(addr, root, pem)
                cells.repoint_board(addr, root)
        finally:
            call(addr, "POST", "auth/token/revoke-self", root)
            print("✓ root token revoked")
    finally:
        fwd.terminate()


if __name__ == "__main__":
    main()
