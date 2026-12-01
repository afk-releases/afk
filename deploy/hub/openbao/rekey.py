#!/usr/bin/env python3
"""
A hub's OpenBao recovery keys, replaced (AFK-2574): the user's command, never a
session's, since it takes the recovery keys there are and is the one moment the
new ones exist in the clear. Standard library only; kubectl reaches the cluster.

  python3 deploy/hub/openbao/rekey.py --context <the hub's context> [--typed]

restore.py ends with this same rekey, using the M5's unseal key it already
holds, so after the cutover the hub's recovery seal is never the M5's key. Run
on its own, it replaces whatever recovery keys the hub has now. In one process:
  1. port-forwards to openbao-0 and checks it is unsealed on an auto-unseal
     seal;
  2. takes as many of the current recovery keys as the seal's threshold:
     typed at a hidden prompt and never echoed, or, at threshold 1 where the
     login Keychain holds `afk-openbao-unseal` (the M5's unseal key, which a
     restore stopped before its rekey leaves as the recovery key), read from
     there. `--typed` asks for it at the prompt instead;
  3. generates a root token from them (cells.py's generate_root), cancels
     any rotation left part-way, and starts one for 3 shares, threshold 2,
     held for verification (`sys/rotate/recovery`), feeding it the same keys;
  4. prints the 3 new keys once, for the user's password manager;
  5. asks for 2 of them back at a hidden prompt. Until both are in, the old
     keys stand: stopping here, or a wrong key three times over, cancels the
     rekey and changes nothing;
  6. checks `sys/seal-status` reports 3 shares, threshold 2, and revokes
     the root token, on every path, failure included.

`sys/rotate/recovery` is OpenBao's authenticated rekey, so the listener keeps
the legacy unauthenticated `sys/rekey-recovery-key` off (its default since
v2.5.0), and nobody who reaches :8200 can start or cancel one.
"""
import getpass
import os
import subprocess
import sys
import time

# Beside this file, which `python3 -I` (deploy/local/up.sh) leaves off the path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cells  # noqa: E402  beside this file: its kubectl and its calls

arg = cells.arg
CTX = cells.CTX
NS = arg("--namespace", "openbao")  # a rehearsal's throwaway namespace; a hub's is openbao
POD = cells.POD
TYPED = "--typed" in sys.argv
# The M5's unseal key, which the seal migration makes the hub's one recovery
# key until the rekey (restore.py). A rehearsal names a throwaway item.
KEYCHAIN_ITEM = arg("--keychain-item", "afk-openbao-unseal")
SHARES, THRESHOLD = 3, 2
ENTRY = "afk hub OpenBao recovery keys"


def keychain_key(item):
    """A generic password from the login Keychain (account `afk`), or None
    where there is no such item or no `security`, as off a Mac. It comes back
    through a pipe, never onto a command line."""
    try:
        res = subprocess.run(["security", "find-generic-password", "-a", "afk", "-s", item, "-w"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return res.stdout.strip() if res.returncode == 0 and res.stdout.strip() else None


def current_keys(need):
    """As many of the recovery keys there are as the seal's threshold."""
    key = None if TYPED or need != 1 else keychain_key(KEYCHAIN_ITEM)
    if key:
        print(f"· the recovery key is the M5's unseal key, read from the Keychain's {KEYCHAIN_ITEM}")
        return [key]
    if need == 1:
        return [getpass.getpass("Recovery key: ").strip()]
    return [getpass.getpass(f"Recovery key {n} of {need} (from \"{ENTRY}\"): ").strip() for n in range(1, need + 1)]


def rekey(addr, keys, before=None):
    """Replace the recovery seal's keys with SHARES new ones, THRESHOLD of
    which open it, taking `keys`, the current ones: a root token from them,
    revoked before this returns or raises. The new keys stand only once
    THRESHOLD of them are typed back; until then the old ones do. `before`
    names a snapshot whose recovery keys are what ENTRY holds now
    (restore.py's rollback file), so that entry is kept for it."""
    root = cells.generate_root(addr, keys)
    try:
        _rotate(addr, root, keys, before)
    finally:
        revoke(addr, root)
        del root


def revoke(addr, root):
    for attempt in (1, 2):
        try:
            cells.call(addr, "POST", "auth/token/revoke-self", root)
            print("✓ root token revoked")
            return
        except (OSError, SystemExit) as e:
            if attempt == 2:
                print(f"✗ couldn't revoke the root token ({e}): revoke it before anything else", file=sys.stderr)
            time.sleep(2)


def _rotate(addr, root, keys, before):
    def call(method, path, body=None):
        out = cells.call(addr, method, path, root, body)
        return out.get("data") or out
    call("DELETE", "sys/rotate/recovery/init")
    attempt = call("PUT", "sys/rotate/recovery/init", {
        "secret_shares": SHARES, "secret_threshold": THRESHOLD, "require_verification": True,
    })
    nonce = attempt["nonce"]
    try:
        done = {}
        for key in keys:
            done = call("PUT", "sys/rotate/recovery/update", {"key": key, "nonce": nonce})
            if done.get("complete"):
                break
        if not done.get("complete"):
            raise SystemExit(f"✗ the rekey did not take {len(keys)} key(s): is it the right key? Nothing changed")
        new = done.get("keys_base64") or done.get("keys") or []
        if len(new) != SHARES:
            raise SystemExit(f"✗ OpenBao's rekey answered {len(new)} key(s), not {SHARES}: cancelled, and nothing changed")
        # Shown before anything else can fail: this response is the only copy.
        print(f"\nThe hub's OpenBao's new recovery keys. Put all {SHARES} in your password")
        if before:
            print(f"manager now, as \"{ENTRY}\"; any {THRESHOLD} make a root token. Rename the")
            print(f"entry already there \"{ENTRY} (before the restore)\" and keep it: those")
            print(f"keys open {before}, should you roll back to it.")
        else:
            print(f"manager now, as \"{ENTRY}\", replacing what is there; any {THRESHOLD} make a")
            print("root token.")
        print("They are stored nowhere else, and this is the only time they are shown.")
        print(f"Until {THRESHOLD} of them are typed back below, the old keys still stand:\n")
        for i, key in enumerate(new, 1):
            print(f"  {i}. {key}")
        print(flush=True)
        vnonce = done.get("verification_nonce") or nonce
        del done, new
        verify(call, vnonce)
    except BaseException:
        # Unverified, the old keys still stand: never leave a rekey half-made.
        try:
            call("DELETE", "sys/rotate/recovery/init")
            print("· rekey cancelled: the old recovery keys still stand", file=sys.stderr)
        except (OSError, SystemExit) as e:
            print(f"✗ couldn't cancel the rekey ({e}): the old keys stand until it is verified or cancelled", file=sys.stderr)
        raise
    s = cells.call(addr, "GET", "sys/seal-status")
    if (s.get("n"), s.get("t")) != (SHARES, THRESHOLD):
        raise SystemExit(f"✗ verified, but the recovery seal reads {s.get('n')} share(s), threshold {s.get('t')}")
    print(f"✓ the recovery seal is the new keys: {SHARES} shares, threshold {THRESHOLD}; the old keys open nothing")


def verify(call, nonce):
    status = call("GET", "sys/rotate/recovery/verify")
    nonce = status.get("nonce") or nonce
    n, misses = 1, 0
    while n <= THRESHOLD:
        key = getpass.getpass(f"New recovery key {n} of {THRESHOLD}, pasted back from your password manager: ").strip()
        try:
            out = call("PUT", "sys/rotate/recovery/verify", {"key": key, "nonce": nonce})
        except SystemExit as e:
            misses += 1
            if misses == 3:
                raise SystemExit(f"✗ three keys refused ({e})") from None
            # A key is only checked once THRESHOLD are in, and a failed check
            # starts the verification again under a new nonce.
            status = call("GET", "sys/rotate/recovery/verify")
            nonce, n = status.get("nonce") or nonce, int(status.get("progress") or 0) + 1
            print(f"✗ refused: they are not {THRESHOLD} of the new keys. Again from key {n}", file=sys.stderr)
            continue
        finally:
            del key
        if out.get("complete"):
            return
        n += 1
    raise SystemExit("✗ the new keys were typed back, but OpenBao didn't call the verification complete")


def main():
    cells.TLS = cells.tls_context(NS)
    port = cells.free_port()
    fwd = subprocess.Popen(
        ["kubectl", "--context", CTX, "-n", NS, "port-forward", f"pod/{POD}", f"{port}:8200"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    addr = f"{'https' if cells.TLS else 'http'}://127.0.0.1:{port}"
    try:
        for _ in range(30):
            try:
                s = cells.call(addr, "GET", "sys/seal-status")
                break
            except (OSError, SystemExit):
                time.sleep(1)
        else:
            raise SystemExit(f"✗ couldn't reach {POD} through a port-forward")
        if not s.get("recovery_seal"):
            raise SystemExit(f"✗ this OpenBao's seal is {s.get('type')}, not an auto-unseal: it has no recovery keys")
        if s.get("sealed"):
            raise SystemExit("✗ this OpenBao is sealed: rekey it once it is unsealed (restore.py, if a restore stopped part-way)")
        print(f"· the recovery seal is {s['n']} share(s), threshold {s['t']}")
        rekey(addr, current_keys(int(s["t"])))
    finally:
        fwd.terminate()


if __name__ == "__main__":
    main()
