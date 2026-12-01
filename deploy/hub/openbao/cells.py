#!/usr/bin/env python3
"""
A hub's OpenBao, set up for its cells (AFK-811): the user's command, never a
session's, since it takes OpenBao's recovery keys and holds a root token for
its length. Standard library only; kubectl reaches the cluster.

  python3 deploy/hub/openbao/cells.py --context <the hub's context>
      [--drop-app] [--kubeconfig <file>] [--keys-stdin]

With --keys-stdin it reads the recovery keys from stdin, one a line, in
place of the hidden prompt: what deploy/local/up.sh passes, piping the
local sample's keys from its .state (AFK-8549). The prompt reads the
terminal itself whenever there is one, so a pipe alone reaches it only
where nothing runs under a terminal.

In one process:
  1. reads the hub's cells key's public half from afk's server pod (the
     server makes it at boot; it is not a secret);
  2. port-forwards to openbao-0 and generates a root token from as many
     recovery keys as its seal's threshold (`sys/seal-status`), typed here
     and never echoed (or read from stdin, with --keys-stdin): two of the three in "afk hub OpenBao recovery keys",
     init.py's or, since the cutover, the ones restore.py's rekey printed
     (AFK-2574). It reads no key from the Mac's Keychain;
  3. mounts JWT auth at `jwt-cells`, trusting that key alone, with four roles:
     - `eso`: an environment's External Secrets, reading
       environment/<scope>/clients/<client>/products/<product>/environments/<env>/*
       for the one environment its JWT names (AFK-2529), and nothing for a
       JWT that names none;
     - `delivery`: a delivery's copy Job in a cell, reading
       delivery/<scope>/clients/<client>/* for that client;
     - `gateway`: a cell's egress gateway's External Secrets (AFK-1000),
       reading gateway/<scope>/clients/<client>/* for that client: what the
       gateway injects for its sessions;
     - `gateway-writer`: afk's server itself, writing that same path for one
       client as it dispatches the client's session, and reading nothing;
     - `gateway-pki`: afk's server again, issuing a certificate from the
       installation's CA (AFK-2634) whose subject names the cell its JWT names
       (`cell:<cell> account:<account>`), and nothing else.
     The `gateway/` KV mount is made if it isn't there, keeping one version
     of each path, so a replaced credential is gone at its next write
     (AFK-2974), and so is the PKI
     mount `pki-gateway/`, whose CA is made once, there, and never exported:
     Bedrock's IAM Roles Anywhere trust anchors name its certificate;
     each policy templated on the JWT's `scope` and `client` claims (and
     eso's on `product` and `environment` too), which afk's server signs
     for a client the asking cell serves;
  4. re-applies init.py's configuration (the KV mounts, and Kubernetes auth's
     role `snapshot` for openbao/openbao);
  5. where `jwt-board` is mounted, which the M5's restored snapshot brings
     (AFK-2005) and board.py makes (AFK-5931), points it at the board key afk's server made in its
     pod (/data/secrets/openbao-jwt.pub.pem) and at nothing else, so the hub
     signs in as the real board and the M5's key is no longer trusted;
  6. with --drop-app, for the cutover's rehearsal on a copy (AFK-1939), and
     only where `jwt-board` is mounted: deletes every key under `afk/app/`
     (the GitHub App, the GitHub reader App, the Vercel integration and each
     other git host's credential, AFK-6370), every version, before step 5
     lets the hub's server sign in, so a copy of the real board can act as
     none of them;
  7. where `jwt-board` is mounted, makes afk's release signing key
     (AFK-1874): `transit/keys/afk-release`, ECDSA P-256 and never
     exported, with policy `release-signing` on jwt-board's role `server`,
     which signs with it and reads its public half (release-signing.ts);
  8. revokes the root token.

Run again, it changes nothing that is already so, and rewrites the roles and
policies. So it is also the one step after the cutover restores the M5's
snapshot over this OpenBao (AFK-1935): the restore replaces everything above,
which only this hub's OpenBao held, and the server writes the gateway's values
again as it dispatches; and it re-points the restored `jwt-board` (step 5).
The recovery keys are its only input.
"""
import base64
import getpass
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Beside this file, which `python3 -I` (deploy/local/up.sh) leaves off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import init  # noqa: E402  beside this file: its configuration, re-applied after a restore


def arg(name, default=None):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


CTX = arg("--context") or sys.exit("--context <the hub's kube context> is required")
# The kubeconfig every kubectl call names, where one is given (AFK-2146).
KUBE = ["--kubeconfig", arg("--kubeconfig")] if arg("--kubeconfig") else []
POD = arg("--pod", "openbao-0")
DROP_APP = "--drop-app" in sys.argv
KEYS_STDIN = "--keys-stdin" in sys.argv
SCOPE = arg("--scope", "board")
ISSUER = "afk-hub-cells"


def tls_context(ns="openbao"):
    """The hub's internal CA (AFK-1063), from its published ConfigMap: OpenBao
    serves TLS only, and its certificate names 127.0.0.1 for this port-forward.
    None where it has none, as a throwaway instance to rehearse against."""
    ca = subprocess.run(
        ["kubectl", *KUBE, "--context", CTX, "-n", ns, "get", "configmap", "afk-internal-ca", "-o", "jsonpath={.data.ca\\.crt}"],
        capture_output=True, text=True,
    ).stdout
    return ssl.create_default_context(cadata=ca) if "BEGIN CERTIFICATE" in ca else None


TLS = None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# A KV mount made version 2 answers 400 for a moment while it upgrades
# (AFK-3161): a fresh OpenBao's gateway/ did so at its first write.
UPGRADING = "Upgrading from non-versioned to versioned data"


def passing(code, said):
    """An answer that goes by within a minute: a mount upgrading, or a node
    not active yet, as init.py waits for (AFK-10817)."""
    return init.not_active(code, said) or (code == 400 and UPGRADING in said)


def call(addr, method, path, token=None, body=None, ok404=False):
    for _ in range(60):
        req = urllib.request.Request(
            f"{addr}/v1/{path}", method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"X-Vault-Token": token} if token else {},
        )
        try:
            with init.opener(TLS).open(req, timeout=60) as res:
                data = res.read()
        except urllib.error.HTTPError as e:
            if ok404 and e.code == 404:
                return None
            said = e.read().decode(errors="replace")
            if passing(e.code, said):
                time.sleep(1)
                continue
            raise SystemExit(f"✗ {method} {path}: HTTP {e.code} {said[:300]}") from None
        return json.loads(data or b"{}")
    raise SystemExit(f"✗ {method} {path}: its mount was still upgrading, or its node not active, after a minute")


def kubectl(*args):
    return subprocess.run(["kubectl", *KUBE, "--context", CTX, *args], capture_output=True, text=True, check=True).stdout


def hub_file(path, tries=30):
    """A file afk's server writes at boot, read in its pod: a minute's grace,
    since a server that has just rolled out can be ready a moment before it
    has written it (AFK-6901)."""
    for i in range(tries):
        r = subprocess.run(["kubectl", *KUBE, "--context", CTX, "-n", "afk", "exec", "deploy/afk-hub", "-c", "afk", "--", "cat", path], capture_output=True, text=True)
        if r.returncode == 0 and "BEGIN PUBLIC KEY" in r.stdout or i == tries - 1:
            return r.stdout
        time.sleep(2)


def public_key():
    pem = hub_file("/data/afk/cells/openbao-jwt.pub.pem")
    if "BEGIN PUBLIC KEY" not in pem:
        raise SystemExit("✗ afk's server has no cells key yet: is it running a release with AFK-811?")
    return pem


def board_public_key():
    """The public half of the board's key afk's server makes at boot on a hub
    (AFK-2005, src/lib/openbao-hub.ts). Not a secret."""
    pem = hub_file("/data/secrets/openbao-jwt.pub.pem")
    if "BEGIN PUBLIC KEY" not in pem:
        raise SystemExit("✗ afk's server has no board key yet: is it running a release with AFK-2005?")
    return pem


def repoint_board(addr, root, pem_of=board_public_key):
    """Where `jwt-board` is mounted, trust the hub's board key alone. Its roles
    and policies are the restored snapshot's, or board.py's, unchanged."""
    auths = call(addr, "GET", "sys/auth", root)
    auths = auths.get("data", auths)
    if "jwt-board/" not in auths:
        print("· no jwt-board here (none restored here, and board.py not run): the board's key is left alone")
        return False
    call(addr, "POST", "auth/jwt-board/config", root, {"jwt_validation_pubkeys": [pem_of()], "jwt_supported_algs": ["RS256"]})
    print("✓ jwt-board trusts this hub's board key alone")
    return True


RELEASE_KEY = "afk-release"
RELEASE_POLICY = (
    f'path "transit/sign/{RELEASE_KEY}" {{ capabilities = ["update"] }}\n'
    f'path "transit/sign/{RELEASE_KEY}/*" {{ capabilities = ["update"] }}\n'
    f'path "transit/keys/{RELEASE_KEY}" {{ capabilities = ["read"] }}\n'
)


def release_key(addr, root):
    """afk's release signing key (AFK-1874, src/lib/release-signing.ts): an
    ECDSA P-256 key in the transit engine that is never exported, made once
    and never replaced, and policy `release-signing` on the board's `server`
    role, which signs with it and reads its public half and nothing more.
    Only where `jwt-board` is mounted, since a hub's server signs in to
    OpenBao only as the real board."""
    auths = call(addr, "GET", "sys/auth", root)
    auths = auths.get("data", auths)
    if "jwt-board/" not in auths:
        print("· no jwt-board here, so no release signing key: this hub's server signs in to OpenBao only as the real board")
        return False
    mounts = call(addr, "GET", "sys/mounts", root)
    mounts = mounts.get("data", mounts)
    if "transit/" not in mounts:
        call(addr, "POST", "sys/mounts/transit", root, {"type": "transit", "description": "afk's release signing key (AFK-1874)"})
        print("✓ mounted transit/")
    if call(addr, "GET", f"transit/keys/{RELEASE_KEY}", root, ok404=True) is None:
        call(addr, "POST", f"transit/keys/{RELEASE_KEY}", root, {"type": "ecdsa-p256", "exportable": False, "allow_plaintext_backup": False})
        print(f"✓ made transit/keys/{RELEASE_KEY}, which is never exported")
    call(addr, "PUT", "sys/policies/acl/release-signing", root, {"policy": RELEASE_POLICY})
    role = call(addr, "GET", "auth/jwt-board/role/server", root, ok404=True)
    if role is None:
        raise SystemExit("✗ jwt-board has no role server for afk's server to sign releases as")
    role = role.get("data", {})
    policies = role.get("token_policies") or []
    if "release-signing" not in policies:
        # The JWT plugin writes a role whole, so it is written back as it reads, with the policy added.
        call(addr, "POST", "auth/jwt-board/role/server", root, {**role, "token_policies": [*policies, "release-signing"]})
    print(f"✓ afk's server signs releases with transit/keys/{RELEASE_KEY}, and reads its public half")
    return True


def drop_app(addr, root):
    """A rehearsal copy's restored store loses every key afk keeps under
    `afk/app/` (AFK-1939, AFK-6370): the GitHub App, the GitHub reader App, the
    Vercel integration and each other git host's credential, every version and
    its metadata. Only on a restored board, which alone has `jwt-board`;
    called before `repoint_board`, while no server can read them."""
    auths = call(addr, "GET", "sys/auth", root)
    auths = auths.get("data", auths)
    if "jwt-board/" not in auths:
        raise SystemExit("✗ --drop-app is for a restored copy of the board, and this OpenBao has no jwt-board")
    held = app_keys(addr, root, "app/")
    for key in held:
        call(addr, "DELETE", f"afk/metadata/{key}", root, ok404=True)
        print(f"✓ afk/{key} removed from this copy")
    if not held:
        print("✓ afk/app/ holds nothing in this copy")


def app_keys(addr, root, folder):
    """Every key under `afk/<folder>`, a sub-folder's included, sorted."""
    keys = ((call(addr, "GET", f"afk/metadata/{folder.rstrip('/')}?list=true", root, ok404=True) or {}).get("data") or {}).get("keys") or []
    return [k for key in sorted(keys) for k in (app_keys(addr, root, folder + key) if key.endswith("/") else [folder + key])]


def recovery_keys():
    """With --keys-stdin, the recovery keys, one a line, from stdin; without
    it None, so generate_root asks for each at a hidden prompt."""
    if not KEYS_STDIN:
        return None
    return [line.strip() for line in sys.stdin.read().splitlines() if line.strip()]


def generate_root(addr, keys=None):
    """A root token from as many recovery keys as the seal's own threshold,
    typed: 2 of 3, init.py's or the ones restore.py's rekey printed. `keys`,
    where a caller already holds them (rekey.py), are used instead."""
    status = call(addr, "GET", "sys/seal-status")
    if not status.get("recovery_seal"):
        raise SystemExit(f"✗ this OpenBao's seal is {status.get('type')}, not an auto-unseal: no recovery keys to generate a root from")
    need = int(status["t"])
    if keys is not None and len(keys) < need:
        raise SystemExit(f"✗ this seal needs {need} recovery keys, and {len(keys)} came")
    call(addr, "DELETE", "sys/generate-root/attempt")
    attempt = call(addr, "PUT", "sys/generate-root/attempt", body={})
    otp, nonce = attempt["otp"], attempt["nonce"]
    done = {}
    for n in range(1, need + 1):
        if keys:
            key = keys[n - 1]
        elif need == 1:
            key = getpass.getpass("Recovery key: ").strip()
        else:
            key = getpass.getpass(f"Recovery key {n} of {need} (from \"afk hub OpenBao recovery keys\"): ").strip()
        done = call(addr, "PUT", "sys/generate-root/update", body={"key": key, "nonce": nonce})
        del key
    if not done.get("complete"):
        call(addr, "DELETE", "sys/generate-root/attempt")
        raise SystemExit(f"✗ generate-root did not complete with {need} key(s): is it the right key?")
    enc = done["encoded_token"]
    raw = base64.b64decode(enc + "=" * (-len(enc) % 4))
    print(f"✓ generated a root token from {need} recovery key(s)")
    return bytes(a ^ b for a, b in zip(raw, otp.encode())).decode()


def configure(addr, root, pem):
    auths = call(addr, "GET", "sys/auth", root)
    if "jwt-cells/" not in auths:
        call(addr, "POST", "sys/auth/jwt-cells", root, {"type": "jwt", "description": "the hub's cells, by JWTs afk's server signs (AFK-811)"})
        auths = call(addr, "GET", "sys/auth", root)
    accessor = auths["jwt-cells/"]["accessor"]
    call(addr, "POST", "auth/jwt-cells/config", root, {"jwt_validation_pubkeys": [pem], "bound_issuer": ISSUER})
    meta = f"identity.entity.aliases.{accessor}.metadata"
    mounts = call(addr, "GET", "sys/mounts", root)
    mounts = mounts.get("data", mounts)
    if "gateway/" not in mounts:
        call(addr, "POST", "sys/mounts/gateway", root, {"type": "kv", "options": {"version": "2"}, "description": "what cells' egress gateways inject, per client (AFK-1000)"})
        print("✓ mounted gateway/")
    # One version of each slot (AFK-2974): the gateway role reads every version
    # it keeps, so a replaced credential goes at the slot's next write.
    call(addr, "POST", "gateway/config", root, {"max_versions": 1})
    kept = call(addr, "GET", "gateway/config", root).get("data", {}).get("max_versions")
    print(f"✓ gateway/ max_versions {kept}")
    for role, mount in (("eso", "environment"), ("delivery", "delivery"), ("gateway", "gateway"), ("gateway-writer", "gateway")):
        if role == "gateway-writer":
            # Writes, and reads nothing back: afk's server hands the value over and is done.
            policy = f'path "{mount}/data/{{{{{meta}.scope}}}}/clients/{{{{{meta}.client}}}}/*" {{ capabilities = ["create", "update"] }}\n'
        else:
            # An environment's store reads its own environment's keys alone
            # (AFK-2529); a template naming a claim its JWT lacks resolves to
            # no path, so a JWT naming no environment reads nothing.
            tail = f"/products/{{{{{meta}.product}}}}/environments/{{{{{meta}.environment}}}}" if role == "eso" else ""
            policy = (
                f'path "{mount}/data/{{{{{meta}.scope}}}}/clients/{{{{{meta}.client}}}}{tail}/*" {{ capabilities = ["read"] }}\n'
                f'path "{mount}/metadata/{{{{{meta}.scope}}}}/clients/{{{{{meta}.client}}}}{tail}/*" {{ capabilities = ["read", "list"] }}\n'
            )
        call(addr, "PUT", f"sys/policies/acl/cells-{role}", root, {"policy": policy})
        call(addr, "POST", f"auth/jwt-cells/role/{role}", root, {
            "role_type": "jwt",
            "bound_audiences": ["openbao"],
            "user_claim": "sub",
            "bound_claims": {"purpose": role},
            "claim_mappings": {"client": "client", "scope": "scope", "cell": "cell", **({"product": "product", "environment": "environment"} if role == "eso" else {})},
            "token_policies": [f"cells-{role}"],
            "token_ttl": "1h",
            "token_max_ttl": "1h",
        })
    gateway_pki(addr, root, accessor, meta)
    print("✓ jwt-cells mounted on the hub's cells key, with roles eso, delivery, gateway, gateway-writer and gateway-pki")


PKI = "pki-gateway"
PKI_ROLE = "gateway"


def gateway_pki(addr, root, accessor, meta):
    """The installation's CA for Bedrock through IAM Roles Anywhere (AFK-2634):
    a PKI mount of its own, its root made inside it once and never exported,
    and one role that issues a day's client certificate whose common name is
    `cell:<cell> account:<anything>`, the cell being the one the issuing JWT
    names (`allowed_domains_template` on the alias's `cell`). Only jwt-cells'
    role `gateway-pki` may issue, and only afk's server holds the key that
    signs its JWTs: the cell claim is the cell whose gateway the server is
    writing for, or `hub` for Check's own calls. Its certificate is public
    (`pki-gateway/ca/pem`), for the AWS account's trust anchor."""
    mounts = call(addr, "GET", "sys/mounts", root)
    mounts = mounts.get("data", mounts)
    if f"{PKI}/" not in mounts:
        call(addr, "POST", f"sys/mounts/{PKI}", root, {
            "type": "pki",
            "description": "the installation's CA, for Bedrock through IAM Roles Anywhere (AFK-2634)",
            "config": {"max_lease_ttl": "87600h"},
        })
        print(f"✓ mounted {PKI}/")
    issuers = call(addr, "GET", f"{PKI}/issuers?list=true", root, ok404=True)
    if not ((issuers or {}).get("data") or {}).get("keys"):
        call(addr, "POST", f"{PKI}/root/generate/internal", root, {
            "common_name": "afk installation CA",
            "issuer_name": "installation",
            "key_type": "ec",
            "key_bits": 256,
            "ttl": "87600h",
        })
        print(f"✓ made the installation's CA in {PKI}/, whose key never leaves it")
    call(addr, "POST", f"{PKI}/roles/{PKI_ROLE}", root, {
        "allowed_domains": [f"cell:{{{{{meta}.cell}}}} account:*"],
        "allowed_domains_template": True,
        "allow_glob_domains": True,
        "allow_globs_in_identity_templates": True,
        "allow_bare_domains": False,
        "allow_subdomains": False,
        "allow_localhost": False,
        "allow_ip_sans": False,
        "allowed_uri_sans": [],
        "allowed_other_sans": [],
        "enforce_hostnames": False,
        "cn_validations": ["hostname"],
        "server_flag": False,
        "client_flag": True,
        "key_type": "ec",
        "key_bits": 256,
        "key_usage": ["DigitalSignature"],
        "ttl": "24h",
        "max_ttl": "24h",
        "no_store": True,
        "require_cn": True,
    })
    call(addr, "PUT", "sys/policies/acl/cells-gateway-pki", root, {"policy": f'path "{PKI}/issue/{PKI_ROLE}" {{ capabilities = ["update"] }}\n'})
    call(addr, "POST", "auth/jwt-cells/role/gateway-pki", root, {
        "role_type": "jwt",
        "bound_audiences": ["openbao"],
        "user_claim": "sub",
        "bound_claims": {"purpose": "gateway-pki"},
        "claim_mappings": {"client": "client", "scope": "scope", "cell": "cell"},
        "token_policies": ["cells-gateway-pki"],
        "token_ttl": "5m",
        "token_max_ttl": "5m",
    })


def main():
    global TLS
    TLS = tls_context()
    pem = public_key()
    port = free_port()
    fwd = subprocess.Popen(
        ["kubectl", *KUBE, "--context", CTX, "-n", "openbao", "port-forward", f"pod/{POD}", f"{port}:8200"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    addr = f"{'https' if TLS else 'http'}://127.0.0.1:{port}"
    try:
        for _ in range(30):
            try:
                call(addr, "GET", "sys/seal-status")
                break
            except (OSError, SystemExit):
                time.sleep(1)
        else:
            raise SystemExit(f"✗ couldn't reach {POD} through a port-forward")
        root = generate_root(addr, recovery_keys())
        try:
            configure(addr, root, pem)
            init.configure(addr, root, call)
            if DROP_APP:
                drop_app(addr, root)
            repoint_board(addr, root)
            release_key(addr, root)
        finally:
            call(addr, "POST", "auth/token/revoke-self", root)
            del root
            print("✓ root token revoked")
    finally:
        fwd.terminate()


if __name__ == "__main__":
    main()
