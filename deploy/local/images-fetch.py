#!/usr/bin/env python3
"""
One image of the local sample's, fetched from a registry into an OCI image
layout (AFK-6948), as images.sh's build writes one, for this machine's
platform alone: what images.sh does in place of building where
AFK_LOCAL_IMAGES_FROM names a registry that holds the images built at the
commit, as a kind copy's pod does. Standard library only.

  deploy/local/images-fetch.py <registry host:port> <repository> <tag> <platform> <layout dir>

The registry is read over TLS without checking its certificate, as
zot-copy.py reads a Zot: it is one the machine reaches on loopback, and each
blob is checked against its digest as it is written.
"""
import hashlib, http.client, json, os, ssl, sys

REGISTRY, REPO, TAG, PLATFORM, OUT = sys.argv[1:6]
OS, ARCH = PLATFORM.split("/", 1)
INDEXES = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")
ACCEPT = ",".join(INDEXES + ("application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"))
CTX = ssl._create_unverified_context()


def get(path, headers=None):
    host, _, port = REGISTRY.partition(":")
    c = http.client.HTTPSConnection(host, int(port or 443), context=CTX, timeout=300)
    c.request("GET", path, headers=headers or {})
    r = c.getresponse()
    if r.status in (301, 302, 307, 308):
        raise SystemExit(f"{REGISTRY}{path} redirects, which a registry on loopback doesn't")
    if r.status != 200:
        raise SystemExit(f"{REGISTRY}{path} answered {r.status}: {r.read()[:200]!r}")
    return r


def blob_path(digest):
    algo, hexd = digest.split(":", 1)
    return os.path.join(OUT, "blobs", algo, hexd)


def write_blob(digest, body):
    if "sha256:" + hashlib.sha256(body).hexdigest() != digest:
        raise SystemExit(f"{digest} doesn't hash as named")
    with open(blob_path(digest), "wb") as f:
        f.write(body)


def fetch_blob(digest):
    path = blob_path(digest)
    if os.path.exists(path):
        return
    r = get(f"/v2/{REPO}/blobs/{digest}")
    h = hashlib.sha256()
    with open(path + ".part", "wb") as f:
        while chunk := r.read(1 << 20):
            h.update(chunk)
            f.write(chunk)
    if "sha256:" + h.hexdigest() != digest:
        os.remove(path + ".part")
        raise SystemExit(f"{REPO}'s blob {digest} doesn't hash as named")
    os.rename(path + ".part", path)


def manifest(ref):
    r = get(f"/v2/{REPO}/manifests/{ref}", {"Accept": ACCEPT})
    body = r.read()
    mtype = r.getheader("Content-Type", "").split(";")[0] or json.loads(body).get("mediaType")
    return body, mtype


os.makedirs(os.path.join(OUT, "blobs", "sha256"), exist_ok=True)
body, mtype = manifest(TAG)
if mtype in INDEXES:
    # This machine's platform alone, as images.sh builds it.
    mine = [m for m in json.loads(body)["manifests"] if m.get("platform", {}).get("os") == OS and m.get("platform", {}).get("architecture") == ARCH]
    if not mine:
        raise SystemExit(f"{REPO}:{TAG} holds no {PLATFORM} image")
    body, mtype = manifest(mine[0]["digest"])
digest = "sha256:" + hashlib.sha256(body).hexdigest()
write_blob(digest, body)
m = json.loads(body)
for d in [m["config"]] + m["layers"]:
    fetch_blob(d["digest"])
with open(os.path.join(OUT, "oci-layout"), "w") as f:
    json.dump({"imageLayoutVersion": "1.0.0"}, f)
with open(os.path.join(OUT, "index.json"), "w") as f:
    json.dump({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": [
        {"mediaType": mtype, "digest": digest, "size": len(body),
         "annotations": {"io.containerd.image.name": f"{REPO}:{TAG}", "org.opencontainers.image.ref.name": TAG}},
    ]}, f)
print(f"✓ {REPO}:{TAG} ({PLATFORM}) from {REGISTRY}")
