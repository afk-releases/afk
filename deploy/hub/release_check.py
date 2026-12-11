"""
afk's published releases, checked against afk's release key (AFK-12421),
its version index read by release_index.py through release_pull.py's
registry, and written out by release_layout.py: what the local sample's pull
(deploy/local/images-fetch.py) and an installation's pull into its hub's Zot
(deploy/hub/pull-release.py, publish-release.py) share. Standard library
only, but for `openssl`, which checks each signature, as the cell agent's
Node checks it (cell-agent/release-verify.mts, whose rules these keep).

The release key: the version index (`<prefix>/release:<commit>`) carries its
public half, but a registry hands that over, so it is used only where the
SHA-256 of its DER matches the fingerprint docs/INSTALL.md gives in the afk
checkout this runs from, which is the public repo at the installation's pin.

A signature is cosign's, at `sha256-<hex>.sig` in the artefact's repository:
some layer of that manifest is a simple-signing payload whose blob is its
digest, that names exactly this digest, and whose signature the key verifies.

Each payload names the afk commit its release was built at (`afk.commit`,
AFK-13939), and that is held to the pin too, read from the same checkout and
never from the index: a registry could otherwise serve another release's
signed images at the pin's tag. Every image the release built names the afk
commit the pin's `Published-from:` trailer names. The cell chart and the
agent image may be carried from the release that built them, where nothing
the chart's version counts changed since (registry-copy.ts, wantsOf), so
each names an afk commit from the last that changed it up to the pin's,
read from the public repo's first-parent history through its trailers.
"""
import base64, hashlib, json, os, re, subprocess, tempfile
from collections import namedtuple

from release_index import artefacts, version_index
from release_pull import DIGEST, Refused, Registry, split

SIMPLE_SIGNING = "application/vnd.dev.cosign.simplesigning.v1+json"
SIGNATURE_ANNOTATION = "dev.cosignproject.cosign/signature"
COSIGN_TYPE = "cosign container image signature"
# An EC P-256 public key's DER (SubjectPublicKeyInfo) starts with these bytes.
P256_SPKI = bytes.fromhex("3059301306072a8648ce3d020106082a8648ce3d030107034200")


def fingerprint_in(install_md):
    """The release key's fingerprint docs/INSTALL.md gives: the one value its check script's `fingerprint=` line names."""
    found = set(re.findall(r"^fingerprint=([0-9a-f]{64})$", open(install_md).read(), re.M))
    if len(found) != 1:
        raise Refused(f"{install_md} gives {'no' if not found else 'more than one'} release key fingerprint")
    return found.pop()


def der_of(pem):
    body = re.sub(r"-----(BEGIN|END) PUBLIC KEY-----|\s", "", pem)
    try:
        return base64.b64decode(body, validate=True)
    except ValueError:
        raise Refused("the version index's key isn't a PEM public key")


def trusted_key(pem, install_md):
    """The index's key, where it is an EC P-256 public key whose DER's SHA-256 is INSTALL.md's fingerprint."""
    der = der_of(pem or "")
    if not der.startswith(P256_SPKI) or len(der) != len(P256_SPKI) + 65:
        raise Refused("the version index's key isn't an ECDSA P-256 public key")
    got, want = hashlib.sha256(der).hexdigest(), fingerprint_in(install_md)
    if got != want:
        raise Refused(f"the version index's key isn't afk's release key: its fingerprint is {got}, and {install_md} gives {want}")
    return pem


PUBLISHED_FROM = "Published-from"
COMMIT_ANNOTATION = "afk.commit"
FULL = re.compile(r"[0-9a-f]{40}")
CHART_YAML = "deploy/cell/chart/Chart.yaml"
# Chart.yaml's annotation naming the agent's files the chart ships, as cells/chart-version.ts reads it.
SHIPS = re.compile(r"^\s*afk\.dev-squad\.com/ships:\s*[\"']?([^\"'\n]*)", re.M)
# What the chart's version leaves out of what it counts (chart-version.ts, UNCOUNTED).
UNCOUNTED = (":(exclude)*.test.ts", ":(exclude)*.fixture.ts")
# The artefacts a release may carry from the one that built them, rather than build.
CARRIED = ("agent", "chart")

# What each signature must name: `commit`, the pin's afk commit, and `carried`, the afk commits a carried
# chart or agent may name, newest first; `floor` says where that range stops at the public repo's root.
Pin = namedtuple("Pin", "commit carried floor")


def git(checkout, *args):
    r = subprocess.run(["git", "-C", checkout, *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise Refused(f"git {' '.join(args[:2])} failed in {checkout}: {r.stderr.strip() or r.returncode}")
    return r.stdout


def counted_paths(chart_yaml):
    """What the chart's version counts: its directory and each shipped file's (chart-version.ts, countedPaths)."""
    m = SHIPS.search(chart_yaml)
    files = m.group(1).split() if m else []
    return sorted({"deploy/cell/chart", *(os.path.dirname(f) for f in files)})


def whole(checkout):
    """Refuses a shallow clone, whose history can't say which commits a carried chart may name."""
    if git(checkout, "rev-parse", "--is-shallow-repository").strip() == "true":
        raise Refused(f"{checkout} is a shallow clone, so its history can't say which commits the chart's signature may name: "
                      "fetch its whole history (git fetch --unshallow) and run this again")


def first_parents(checkout):
    """Each commit on HEAD's first-parent line, newest first: (its sha, whether it has a parent, the afk commit its Published-from: trailer names)."""
    log = git(checkout, "log", "--first-parent", f"--format=%H %P%x1f%(trailers:key={PUBLISHED_FROM},valueonly)%x1e", "HEAD")
    commits = (c.strip("\n").split("\x1f") for c in log.split("\x1e") if c.strip())
    return [(h.split()[0], len(h.split()) > 1, f.strip()) for h, f in commits]


def mirrored_since(line, last):
    """The afk commits the public commits of `line` mirror, from its head down to `last`, and whether `last` has a parent."""
    carried = []
    for sha, parented, mirrored in line:
        carried += [mirrored] if FULL.fullmatch(mirrored) else []
        if sha == last:
            return carried, parented
    return carried, False


def pin_of(checkout):
    """What each signature must name at the pin `checkout` (a checkout of afk-releases/afk) is checked out at."""
    whole(checkout)
    line = first_parents(checkout)
    if not FULL.fullmatch(line[0][2]):
        raise Refused(f"{checkout} isn't a checkout of afk-releases/afk: its HEAD, {line[0][0][:12]}, names no afk commit in a {PUBLISHED_FROM}: trailer")
    paths = counted_paths(git(checkout, "show", f"HEAD:{CHART_YAML}"))
    carried, parented = mirrored_since(line, git(checkout, "rev-list", "-1", "--first-parent", "HEAD", "--", *paths, *UNCOUNTED).strip())
    floor = None if parented else f"the cell chart was last changed before the public repo's root, so the commits it may name start at the root's, afk {carried[-1][:12]}"
    return Pin(line[0][2], carried, floor)


def commit_of(payload):
    try:
        named = (json.loads(payload).get("optional") or {}).get(COMMIT_ANNOTATION)
    except (ValueError, AttributeError):
        return None
    return named if isinstance(named, str) else None


def may_name(name, pin):
    """The afk commits `name`'s signature may name: any of `pin.carried` for a chart or agent a release may carry, else the pin's own."""
    return pin.carried if name in CARRIED else [pin.commit]


def signed_for(art, payloads, pin):
    """The afk commit the artefact `art`, (name, repository, digest), is signed for by `payloads`, of those it may be;
    refuses one signed for none of them, naming both commits."""
    name, repo, digest = art
    named = [commit_of(p) or "no commit" for p in payloads]
    ok = [c for c in named if c in may_name(name, pin)]
    if ok:
        return ok[0]
    got = ", ".join(sorted({c[:12] for c in named}))
    if name in CARRIED:
        raise Refused(f"{name}: {repo}@{digest} is signed for afk {got}, not for one from afk {pin.carried[-1][:12]}, the last to change the cell chart"
                      f" or what it ships, to the pin's afk {pin.commit[:12]}")
    raise Refused(f"{name}: {repo}@{digest} is signed for afk {got}, not for the pin's afk {pin.commit[:12]}")


def payload_names(payload, digest):
    try:
        critical = json.loads(payload).get("critical")
    except (ValueError, AttributeError):
        return False
    return isinstance(critical, dict) and critical.get("type") == COSIGN_TYPE and (critical.get("image") or {}).get("docker-manifest-digest") == digest


def signature_holds(pem, payload, signature):
    """Whether `signature` (base64 ASN.1 DER) is the key's over the payload, by openssl."""
    if not re.fullmatch(r"[A-Za-z0-9+/]+=*", signature or ""):
        return False
    with tempfile.TemporaryDirectory() as d:
        for name, data in (("key.pem", pem.encode()), ("payload", payload), ("sig", base64.b64decode(signature))):
            with open(os.path.join(d, name), "wb") as f:
                f.write(data)
        r = subprocess.run(["openssl", "dgst", "-sha256", "-verify", "key.pem", "-signature", "sig", "payload"], cwd=d,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return r.returncode == 0


def signature_tag(digest):
    if not DIGEST.fullmatch(digest or ""):
        raise Refused(f"{digest} is not a digest")
    return f"sha256-{digest[7:]}.sig"


def simple_signings(reg, repo, layers):
    """Each (payload, signature) of the layers a signature manifest carries in simple-signing's shape."""
    for layer in layers:
        sig = (layer.get("annotations") or {}).get(SIGNATURE_ANNOTATION)
        if all((layer.get("mediaType") == SIMPLE_SIGNING, isinstance(sig, str), DIGEST.fullmatch(layer.get("digest") or ""))):
            yield payload_at(reg, repo, layer["digest"]), sig


def payload_at(reg, repo, digest):
    """The payload blob at `digest`, or nothing where it can't be read whole."""
    try:
        return reg.blob(repo, digest)
    except (Refused, SystemExit):
        return b""


def signed_by(pem, digest, signings):
    """Each payload of `signings`, (payload, signature), that names `digest` and that the key signed."""
    return [payload for payload, sig in signings if payload_names(payload, digest) and signature_holds(pem, payload, sig)]


def key_signed(reg, repo, digest, pem):
    """(the payloads naming `repo@digest` that the key signed, None), or (None, why there are none)."""
    if not DIGEST.fullmatch(digest or ""):
        return None, f"{digest} is not a digest"
    try:
        raw, _ = reg.manifest(repo, signature_tag(digest))
    except SystemExit:
        return None, f"{repo}@{digest} carries no signature"
    try:
        layers = json.loads(raw).get("layers") or []
    except ValueError:
        return None, f"{repo}@{digest}'s signature manifest is not JSON"
    payloads = signed_by(pem, digest, simple_signings(reg, repo, layers))
    if payloads:
        return payloads, None
    return None, f"{repo}@{digest} carries no signature by afk's release key that names it"


def unsigned_because(reg, repo, digest, pem):
    """Why `repo@digest` carries no signature by the key that names it, or None where it does."""
    return key_signed(reg, repo, digest, pem)[1]


def signature_for(reg, art, key, pin):
    """The afk commit the artefact `art`, (name, repository, digest), is signed for by the key; refuses where it isn't, or is for another."""
    name, repo, digest = art
    payloads, why = key_signed(reg, repo, digest, key)
    if why:
        raise Refused(f"{name}: {why}")
    return signed_for(art, payloads, pin)


def checked(base, commit, checkout):
    """The version afk `commit` as published at `base`, every signature checked against the pin `checkout`, a checkout of
    afk-releases/afk, is at: (registry, prefix, index, key, artefacts, pin, the afk commit each artefact's signature names)."""
    pin = pin_of(checkout)
    host, prefix = split(base)
    reg = Registry(host)
    ix = version_index(reg, prefix, commit)
    key = trusted_key((ix.get("key") or {}).get("pem"), os.path.join(checkout, "docs", "INSTALL.md"))
    arts = artefacts(reg, prefix, ix)
    signed = {art[0]: signature_for(reg, art, key, pin) for art in arts}
    if pin.floor:
        print(f"✓ {pin.floor}")
    return reg, prefix, ix, key, arts, pin, signed
