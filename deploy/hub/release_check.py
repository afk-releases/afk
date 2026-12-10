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
"""
import base64, hashlib, json, os, re, subprocess, tempfile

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
    """Whether one of `signings`, (payload, signature), is a payload naming `digest` that the key signed."""
    return any(payload_names(payload, digest) and signature_holds(pem, payload, sig) for payload, sig in signings)


def unsigned_because(reg, repo, digest, pem):
    """Why `repo@digest` carries no signature by the key that names it, or None where it does."""
    if not DIGEST.fullmatch(digest or ""):
        return f"{digest} is not a digest"
    try:
        raw, _ = reg.manifest(repo, signature_tag(digest))
    except SystemExit:
        return f"{repo}@{digest} carries no signature"
    try:
        layers = json.loads(raw).get("layers") or []
    except ValueError:
        return f"{repo}@{digest}'s signature manifest is not JSON"
    if signed_by(pem, digest, simple_signings(reg, repo, layers)):
        return None
    return f"{repo}@{digest} carries no signature by afk's release key that names it"


def checked(base, commit, install_md):
    """The version afk `commit` as published at `base`, every signature checked: (registry, prefix, index, key, artefacts)."""
    host, prefix = split(base)
    reg = Registry(host)
    ix = version_index(reg, prefix, commit)
    key = trusted_key((ix.get("key") or {}).get("pem"), install_md)
    arts = artefacts(reg, prefix, ix)
    for name, repo, digest in arts:
        why = unsigned_because(reg, repo, digest, key)
        if why:
            raise Refused(f"{name}: {why}")
    return reg, prefix, ix, key, arts
