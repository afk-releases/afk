"""
The entries of a hub's release.json that publish-release.py copies (AFK-638):
each image and the chart, and beside each signed one its cosign signature
manifest at cosign's tag for its digest (AFK-1874). releaseEntries in
src/lib/delivery/release-copy.ts reads the same release.json for afk's own
copy (AFK-2146), and the tag is signatureTag's in src/lib/release-signing.ts;
release-copy.test.ts runs this beside them on the same release.json, so a
change to either side fails the suite (AFK-4181).
"""
import json, re

DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
NAME = re.compile(r"^[a-z0-9]+([._/-][a-z0-9]+)*$")
TAG = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")


def signature_tag(digest):
    """cosign's tag for a signature of `digest`, in the artefact's own repository."""
    if not (isinstance(digest, str) and DIGEST.fullmatch(digest)):
        raise ValueError(f"{digest} is not a sha256 digest")
    return f"sha256-{digest[7:]}.sig"


def entries(rel):
    """Each entry to copy, or ValueError naming one that isn't a release image."""
    out = []
    for e in list(rel.get("images") or []) + ([rel["chart"]] if rel.get("chart") else []):
        e = dict(e)
        sig = e.pop("signature", None)
        out.append(e)
        if sig is not None:
            if not (isinstance(sig, str) and DIGEST.fullmatch(sig) and isinstance(e.get("digest"), str) and DIGEST.fullmatch(e["digest"])):
                raise ValueError(f"release.json names a signature that isn't a digest: {json.dumps(e)}")
            out.append({"from": e["from"], "digest": sig, "to": e["to"], "tag": signature_tag(e["digest"])})
    for e in out:
        ok = all(isinstance(e.get(k), str) for k in ("from", "to", "digest", "tag"))
        if not (ok and NAME.fullmatch(e["from"]) and e["from"].startswith("release/") and NAME.fullmatch(e["to"]) and e["to"].startswith("afk/")
                and DIGEST.fullmatch(e["digest"]) and TAG.fullmatch(e["tag"])):
            raise ValueError(f"release.json names something that isn't a release image: {json.dumps(e)}")
    return out
