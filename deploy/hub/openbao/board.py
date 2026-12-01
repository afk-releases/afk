#!/usr/bin/env python3
"""
A hub's OpenBao, set up for its board (AFK-5931): the user's command, never a
session's, since it takes OpenBao's recovery keys and holds a root token for
its length. Standard library only; kubectl reaches the cluster.

  python3 deploy/hub/openbao/board.py --context <the hub's context>
      [--dry-run] [--yes] [--kubeconfig <file>] [--pod openbao-0] [--keys-stdin]

With --keys-stdin it reads the recovery keys from stdin, one a line, as
cells.py does: what deploy/local/up.sh hands it, from the sample's .state.

In one process:
  1. reads the public half of the board's key from afk's server pod (the
     server makes it at boot on a hub, AFK-2005; it is not a secret);
  2. port-forwards to openbao-0 and generates a root token from as many
     recovery keys as its seal's threshold, typed and never echoed, as
     cells.py does;
  3. reads what is there and prints every change it would make: a mount or a
     role it would make, and a policy, a role or jwt-board's trust it would
     rewrite, each with what it is now and what it would be;
  4. unless --dry-run, asks once (or not, with --yes) and makes those changes;
  5. revokes the root token.

What it makes, idempotently:
  - the KV mounts afk uses (init.py's list: afk/, working/, environment/,
    delivery/, export/), where one is missing;
  - JWT auth at `jwt-board`, trusting the board's key alone, for afk's server
    and its sessions (ADR 0060). The server signs `kind: server` for itself
    and `kind: session` for each session, with claims product, client and job;
  - policy `server-board`: afk's server reads and writes afk/, writes (never
    reads) working/board/, reads delivery/board/, and writes its clients'
    delivery credentials there;
  - policy `session-board`, templated on jwt-board's accessor: a session reads
    its own product's and client's working secrets for its own job, and
    nothing else;
  - roles `server` and `session` on jwt-board. `server` keeps
    `release-signing` where cells.py has added it (AFK-1874).

The M5's OpenBao also held its integration tier's scope (`jwt-dev-2351`) and
its External Secrets' policies and roles (eso-afk, eso-zot). Nothing on a hub
signs in through them, so this neither writes nor deletes them: it names any
it finds as left from the M5.

On a hub restored from the M5's snapshot, the first run changes nothing: these
are the policies the M5's `configure` wrote. On a new hub, run it after
init.py and before cells.py, which then makes the release signing key.
"""
import difflib
import json
import os
import re
import sys

# Beside this file, which `python3 -I` leaves off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cells  # noqa: E402  beside this file: the root token, the port-forward and the board key
import init  # noqa: E402  beside this file: the KV mounts

DRY_RUN = "--dry-run" in sys.argv
YES = "--yes" in sys.argv
SCOPE = "board"
MOUNT = f"jwt-{SCOPE}"
# Kept by cells.py on the server role (AFK-1874); this script leaves it be.
KEPT_ON_SERVER = ["release-signing"]
# The M5's, which a restore brought and nothing on a hub reads.
M5_POLICIES = ["eso-afk", "eso-zot", "server-dev-2351", "session-dev-2351"]
M5_K8S_ROLES = ["eso-afk", "eso-zot"]
M5_AUTHS = ["jwt-dev-2351/"]


# ---------------------------------------------------------------- policies

def session_policy(scope, accessor):
    meta = lambda k: f"{{{{identity.entity.aliases.{accessor}.metadata.{k}}}}}"  # noqa: E731
    p, c, j = meta("product"), meta("client"), meta("job")
    return f"""
# A {scope} session: its own product's and client's working secrets, for its job.
path "working/data/{scope}/products/{p}/{j}/*" {{ capabilities = ["read"] }}
path "working/metadata/{scope}/products/{p}/{j}/*" {{ capabilities = ["list"] }}
path "working/data/{scope}/clients/{c}/{j}/*" {{ capabilities = ["read"] }}
path "working/metadata/{scope}/clients/{c}/{j}/*" {{ capabilities = ["list"] }}
"""


def server_policy(scope):
    # The board's server deletes a client's delivery credential only on a
    # person's Remove on the client's Credentials card (AFK-8310), refused
    # while a target, a tool or a Vercel installation names it: its signing
    # identities are keys born in the store that nothing can remake.
    return f"""
# afk's server for scope {scope}: it writes its sessions' working secrets and
# never reads them back. A spawn reads them as the session.
path "working/data/{scope}/*" {{ capabilities = ["create", "update", "delete"] }}
path "working/metadata/{scope}/*" {{ capabilities = ["list", "delete"] }}
# Delivery credentials (AFK-636): read only by afk's delivery code, for its
# own scope's targets, per client. Never a session's or a check's.
path "delivery/data/{scope}/*" {{ capabilities = ["read"] }}
# Written by afk's server alone (AFK-645): the ops manager's tools copy a
# working credential into one, or generate a signing key there, and no
# value passes through a session. Per client; on the board deleted, every
# version, only by a person's Remove (AFK-8310), on a tier cleared at a reseed.
path "delivery/data/{scope}/clients/*" {{ capabilities = ["create", "read", "update"] }}
path "delivery/metadata/{scope}/clients/*" {{ capabilities = ["list", "delete"] }}

# afk's own secrets: Claude account tokens, the App key, the storage SAS.
path "afk/data/*" {{ capabilities = ["create", "read", "update", "delete", "list"] }}
path "afk/metadata/*" {{ capabilities = ["read", "list", "delete"] }}
# The lander's push to Zot (AFK-648): a delivery and build secret.
path "delivery/data/build/zot-push" {{ capabilities = ["read"] }}
# Zot's deliver sign-in (AFK-1144), the one user that may delete in
# delivered/**: read by afk's delivery code alone, for its copies and the
# retention after a delivery verifies.
path "delivery/data/build/zot-deliver" {{ capabilities = ["read"] }}
"""


def server_role(scope, kept=()):
    return {
        "role_type": "jwt",
        "bound_audiences": ["openbao"],
        "bound_subject": "afk-server",
        "bound_claims": {"kind": "server"},
        "user_claim": "sub",
        "token_policies": [f"server-{scope}", *kept],
        "token_ttl": "15m",
        "token_max_ttl": "1h",
    }


def session_role(scope):
    return {
        "role_type": "jwt",
        "bound_audiences": ["openbao"],
        "bound_claims": {"kind": "session"},
        # One entity per product, client and job, not per session: the
        # policy reads the alias's metadata, which is the same for all of
        # them (sessionAlias in src/lib/openbao.ts, AFK-2405).
        "user_claim": "alias",
        "claim_mappings": {"product": "product", "client": "client", "job": "job"},
        "token_policies": [f"session-{scope}"],
        # Periodic: renewed by afk while the session lives, revoked at
        # its end, and gone a day after afk stops renewing it.
        "token_period": "24h",
    }


# ------------------------------------------------------------------- plan

def seconds(v):
    """A duration as OpenBao reads it back: "15m" and 900 are the same."""
    if isinstance(v, (int, float)):
        return int(v)
    m = re.fullmatch(r"(\d+)([smh]?)", str(v))
    return int(m[1]) * {"": 1, "s": 1, "m": 60, "h": 3600}[m[2]] if m else v


def role_drift(want, have):
    """Each field of `want` that `have` reads otherwise, as `field: now → would be`."""
    out = []
    for k, w in want.items():
        h = (have or {}).get(k)
        if k.startswith("token_") and k.endswith(("ttl", "period")):
            h, w = f"{seconds(h or 0)}s", f"{seconds(w)}s"
            same = h == w
        elif isinstance(w, list):
            same = sorted(h or []) == sorted(w)
            h, w = json.dumps(h), json.dumps(w)
        else:
            same = (h or ({} if isinstance(w, dict) else "")) == w
            h, w = json.dumps(h), json.dumps(w)
        if not same:
            out.append(f"{k}: {h} → {w}")
    return out


def text_drift(have, want):
    """The lines of a policy that differ, `-` for what goes and `+` for what comes."""
    return [l for l in difflib.ndiff((have or "").strip().splitlines(), want.strip().splitlines()) if l[:1] in "+-"]


class Plan:
    def __init__(self):
        self.changes = []  # (line, detail lines, write)

    def add(self, line, write, detail=()):
        self.changes.append((line, list(detail), write))


def plan(addr, root, pub):
    call = cells.call
    p = Plan()
    mounts = call(addr, "GET", "sys/mounts", root)
    mounts = mounts.get("data", mounts)
    for name, desc in init.KV_MOUNTS.items():
        if f"{name}/" not in mounts:
            p.add(f"+ mount {name}/ (KV v2)", lambda name=name, desc=desc: call(
                addr, "POST", f"sys/mounts/{name}", root, {"type": "kv", "options": {"version": "2"}, "description": desc}))

    auths = call(addr, "GET", "sys/auth", root)
    auths = auths.get("data", auths)
    fresh = f"{MOUNT}/" not in auths
    if fresh:
        p.add(f"+ auth {MOUNT}/ (JWT), for afk's server and its sessions", lambda: call(
            addr, "POST", f"sys/auth/{MOUNT}", root, {"type": "jwt", "description": f"afk's {SCOPE} server and its sessions"}))
        have_config, have_server, have_session = {}, None, None
    else:
        have_config = (call(addr, "GET", f"auth/{MOUNT}/config", root, ok404=True) or {}).get("data") or {}
        have_server = (call(addr, "GET", f"auth/{MOUNT}/role/server", root, ok404=True) or {}).get("data")
        have_session = (call(addr, "GET", f"auth/{MOUNT}/role/session", root, ok404=True) or {}).get("data")

    keys = [k.strip() for k in have_config.get("jwt_validation_pubkeys") or []]
    algs = have_config.get("jwt_supported_algs") or []
    if keys != [pub.strip()] or algs != ["RS256"]:
        if fresh or not keys:
            line = f"+ {MOUNT}/config: trusts this hub's board key alone (RS256)"
        else:
            if keys == [pub.strip()]:
                why = f"takes {json.dumps(algs)}"
            elif pub.strip() in keys:
                why = f"trusts {len(keys)} keys, the board key among them"
            else:
                why = "trusts another key"
            line = f"~ {MOUNT}/config: {why}; it would trust this hub's board key alone (RS256)"
        p.add(line, lambda: call(
            addr, "POST", f"auth/{MOUNT}/config", root, {"jwt_validation_pubkeys": [pub], "jwt_supported_algs": ["RS256"]}))

    def accessor():
        a = call(addr, "GET", "sys/auth", root)
        return a.get("data", a)[f"{MOUNT}/"]["accessor"]

    for name, want_of in ((f"server-{SCOPE}", lambda: server_policy(SCOPE)), (f"session-{SCOPE}", lambda: session_policy(SCOPE, accessor()))):
        have = (call(addr, "GET", f"sys/policies/acl/{name}", root, ok404=True) or {}).get("data", {}).get("policy")
        if fresh and name.startswith("session-"):
            # Templated on the accessor of a mount not made yet.
            if have is not None:
                p.add(f"~ policy {name}: rewritten for the new {MOUNT}/'s accessor", lambda name=name, want_of=want_of: put_policy(addr, root, name, want_of()))
            else:
                p.add(f"+ policy {name}", lambda name=name, want_of=want_of: put_policy(addr, root, name, want_of()))
            continue
        want = want_of()
        if have is None:
            p.add(f"+ policy {name}", lambda name=name, want=want: put_policy(addr, root, name, want))
        elif have.strip() != want.strip():
            p.add(f"~ policy {name}", lambda name=name, want=want: put_policy(addr, root, name, want), text_drift(have, want))

    kept = [k for k in KEPT_ON_SERVER if k in ((have_server or {}).get("token_policies") or [])]
    for role, want in (("server", server_role(SCOPE, kept)), ("session", session_role(SCOPE))):
        have = have_server if role == "server" else have_session
        write = lambda role=role, want=want: call(addr, "POST", f"auth/{MOUNT}/role/{role}", root, want)
        if have is None:
            p.add(f"+ role {MOUNT}/{role}", write)
        else:
            drift = role_drift(want, have)
            if drift:
                p.add(f"~ role {MOUNT}/{role}", write, drift)
    return p, leftovers(addr, root, auths)


def put_policy(addr, root, name, text):
    cells.call(addr, "PUT", f"sys/policies/acl/{name}", root, {"policy": text})


def leftovers(addr, root, auths):
    call = cells.call
    found = [f"auth {a}" for a in M5_AUTHS if a in auths]
    policies = ((call(addr, "GET", "sys/policies/acl?list=true", root, ok404=True) or {}).get("data") or {}).get("keys") or []
    found += [f"policy {n}" for n in M5_POLICIES if n in policies]
    if "kubernetes/" in auths:
        roles = ((call(addr, "GET", "auth/kubernetes/role?list=true", root, ok404=True) or {}).get("data") or {}).get("keys") or []
        found += [f"kubernetes role {n}" for n in M5_K8S_ROLES if n in roles]
    return found


# ------------------------------------------------------------------- main

def show(p, left):
    for line, detail, _ in p.changes:
        print(line)
        for d in detail:
            print(f"    {d}")
    for f in left:
        print(f"· {f}: left from the M5, not managed here")
    if not p.changes:
        print(f"✓ no change: {MOUNT}, its policies and roles, and the KV mounts are as this script makes them")


def confirm(n):
    if DRY_RUN:
        print(f"· dry run: {n} change(s) shown, nothing written")
        return False
    if YES:
        return True
    try:
        answer = input(f"Write these {n} change(s)? [y/N] ")
    except EOFError:
        answer = ""
    if answer.strip().lower() not in ("y", "yes"):
        print("· nothing written")
        return False
    return True


def main():
    cells.TLS = cells.tls_context()
    pub = cells.board_public_key()
    port = cells.free_port()
    fwd = cells.subprocess.Popen(
        ["kubectl", *cells.KUBE, "--context", cells.CTX, "-n", "openbao", "port-forward", f"pod/{cells.POD}", f"{port}:8200"],
        stdout=cells.subprocess.DEVNULL, stderr=cells.subprocess.DEVNULL,
    )
    addr = f"{'https' if cells.TLS else 'http'}://127.0.0.1:{port}"
    try:
        for _ in range(30):
            try:
                cells.call(addr, "GET", "sys/seal-status")
                break
            except (OSError, SystemExit):
                cells.time.sleep(1)
        else:
            raise SystemExit(f"✗ couldn't reach {cells.POD} through a port-forward")
        # With --keys-stdin the recovery keys come down stdin, as cells.py takes them (AFK-10249).
        root = cells.generate_root(addr, cells.recovery_keys())
        try:
            p, left = plan(addr, root, pub)
            show(p, left)
            if p.changes and confirm(len(p.changes)):
                for line, _, write in p.changes:
                    write()
                print(f"✓ wrote {len(p.changes)} change(s)")
        finally:
            cells.call(addr, "POST", "auth/token/revoke-self", root)
            del root
            print("✓ root token revoked")
    finally:
        fwd.terminate()


if __name__ == "__main__":
    main()
