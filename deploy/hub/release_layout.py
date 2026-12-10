"""
afk's published release written out (AFK-12421), once release_check.py has
checked it: an image as an OCI layout, the whole image or one platform's
manifest, as images.sh's build writes one and zot-copy.py copies one, and the
cell chart's helm package with the agent it names. What the local sample's
pull (deploy/local/images-fetch.py) and an installation's pull into its hub's
Zot (deploy/hub/pull-release.py, publish-release.py) share. Standard library
only.
"""
import json, os, re, tarfile

from release_pull import INDEX_TYPES, Refused, sha256

CHART_LAYER = "application/vnd.cncf.helm.chart.content.v1.tar+gzip"


def chart_package(reg, repo, digest, to):
    """The helm package the chart's manifest carries, written to `to`: its sha256, which a hub's values name."""
    body, _ = reg.manifest(repo, digest)
    layers = [l for l in json.loads(body).get("layers") or [] if l.get("mediaType") == CHART_LAYER]
    if len(layers) != 1:
        raise Refused(f"{repo}@{digest} carries no one chart package")
    reg.blob(repo, layers[0]["digest"], to)
    return layers[0]["digest"]


def chart_agent_tag(tgz, digest):
    """The tag the chart package names the agent at, where it names it by the release's agent digest."""
    with tarfile.open(tgz) as t:
        values = t.extractfile("afk-cell/values.yaml").read().decode()
    m = re.search(r'^agentImage:\s*"?afk/agent:([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})@(sha256:[0-9a-f]{64})"?\s*$', values, re.M)
    if not m:
        raise Refused("the release's chart names no agent image")
    if m.group(2) != digest:
        raise Refused(f"the release's chart names the agent at {m.group(2)}, not the {digest} the version index names")
    return m.group(1)


def for_platform(reg, repo, ref, platform):
    """(body, media type, digest) of `repo` at `ref`, a digest or a tag, or, given `os/arch` and an index, of that
    platform's manifest in it. A tag's digest is the hash of what the registry answered, an index or a plain manifest."""
    body, mtype = reg.manifest(repo, ref)
    digest = sha256(body)
    if not platform or mtype not in INDEX_TYPES:
        return body, mtype, digest
    want = dict(zip(("os", "architecture"), platform.split("/", 1)))
    mine = [m for m in json.loads(body)["manifests"] if {k: (m.get("platform") or {}).get(k) for k in want} == want]
    if not mine:
        raise SystemExit(f"{repo}@{digest[:19]} holds no {platform} image")
    return (*reg.manifest(repo, mine[0]["digest"]), mine[0]["digest"])


def write_blobs(reg, repo, stack, blobs):
    """Each (manifest body, digest) in `stack` and everything under it, manifests and blobs, into the layout's `blobs` directory."""
    while stack:
        b, d = stack.pop()
        with open(os.path.join(blobs, d[7:]), "wb") as f:
            f.write(b)
        m = json.loads(b)
        stack += [(reg.manifest(repo, c["digest"])[0], c["digest"]) for c in m.get("manifests") or []]
        for blob in ([m["config"]] if m.get("config") else []) + (m.get("layers") or []):
            if not os.path.exists(os.path.join(blobs, blob["digest"][7:])):
                reg.blob(repo, blob["digest"], os.path.join(blobs, blob["digest"][7:]))


def write_layout(source, out, ref_name, platform=None):
    """An OCI layout of `source`, a (registry, repository, ref) whose ref is a digest or a tag, under `out`, its index naming it `ref_name`: the whole
    image, or, given `os/arch`, that platform's manifest alone. Its digest, as the layout names it."""
    reg, repo, ref = source
    blobs = os.path.join(out, "blobs", "sha256")
    os.makedirs(blobs, exist_ok=True)
    body, mtype, digest = for_platform(reg, repo, ref, platform)
    write_blobs(reg, repo, [(body, digest)], blobs)
    with open(os.path.join(out, "oci-layout"), "w") as f:
        json.dump({"imageLayoutVersion": "1.0.0"}, f)
    with open(os.path.join(out, "index.json"), "w") as f:
        json.dump({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": [
            {"mediaType": mtype, "digest": digest, "size": len(body),
             "annotations": {"io.containerd.image.name": ref_name, "org.opencontainers.image.ref.name": ref_name.rsplit(":", 1)[-1]}},
        ]}, f)
    return digest
