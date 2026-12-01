#!/usr/bin/env python3
"""
One image, its index and every platform, copied between two Zots in a
cluster, each reached through `kubectl port-forward` (AFK-811). Neither Zot's
push side is routed, and a port-forward drops long streams: on 14 Oct a
runner layer of 650 MB never got through oras, over HTTP/2 or HTTP/1.1. So
blobs are read in ranges and pushed as chunked OCI uploads, each resumed from
the registry's own offset after a fresh port-forward. Standard library only.

  deploy/cell/zot-copy.py <source namespace> <target namespace> <repository> <tag> <context>
  deploy/cell/zot-copy.py layout:<oci layout dir> <target namespace> <repository> <tag> <context>
  deploy/cell/zot-copy.py <source namespace> <target namespace> <repository> <tag> <context> <source repository>@<digest>

A `layout:` source is a local OCI image layout (deploy/hub/image.sh's build),
whose image is the one its index.json names with that tag. A sixth argument
copies exactly that digest from another repository of the source, and tags it
<repository>:<tag> in the target: how a hub delivery publishes a release a
cell built under `release/` (AFK-638, deploy/hub/publish-release.py).

A hub's Zot takes an anonymous push from whoever reaches its port; a cell's
takes its builder's. Where ZOT_COPY_TO_AUTH_FILE names a file holding
`<user>:<password>`, every request to the target signs in with it, as a full
copy's install pushes the agent's image into its cell's Zot (AFK-3161). The
password is read from that file alone, never an argument.
"""
import base64, json, os, socket, ssl, subprocess, sys, time, http.client

SRC_NS, DST_NS, REPO, TAG, CTX = sys.argv[1:6]
SRC_REPO, SRC_REF = (sys.argv[6].split("@", 1) if len(sys.argv) > 6 else (REPO, TAG))
if len(sys.argv) > 6 and not SRC_REF.startswith("sha256:"):
    raise SystemExit(f"{sys.argv[6]} is not pinned by digest")
CHUNK = 16 << 20
CTXSSL = ssl._create_unverified_context()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def auth_of(path):
    """The Basic sign-in a file of `<user>:<password>` holds, or None where no file is named."""
    if not path:
        return None
    return "Basic " + base64.b64encode(open(path, "rb").read().strip()).decode()


TO_AUTH = auth_of(os.environ.get("ZOT_COPY_TO_AUTH_FILE"))


class Fwd:
    def __init__(self, ns, auth=None):
        self.ns, self.proc, self.port, self.auth = ns, None, None, auth

    def up(self):
        self.down()
        self.port = free_port()
        self.proc = subprocess.Popen(["kubectl", "--context", CTX, "-n", self.ns, "port-forward", "svc/zot", f"{self.port}:443"],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(30):
            try:
                # A hub's gate answers 502 until Zot listens behind it: only an answer below 500 is Zot (AFK-8519).
                c = self.conn(); c.request("GET", "/v2/"); r = c.getresponse(); r.read()
                if r.status < 500: return
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(1)
        raise SystemExit(f"no port-forward to {self.ns}")

    def down(self):
        if self.proc:
            self.proc.terminate(); self.proc.wait()
        self.proc = None

    def conn(self):
        c = http.client.HTTPSConnection("127.0.0.1", self.port, context=CTXSSL, timeout=120)
        if self.auth:
            send = c.request
            c.request = lambda method, url, body=None, headers={}: send(method, url, body=body, headers={**headers, "Authorization": self.auth})
        return c


def retry(fwds, fn, what):
    for attempt in range(40):
        try:
            return fn()
        except (OSError, http.client.HTTPException) as e:
            print(f"  {what}: {e.__class__.__name__} {e}; again", flush=True)
            for f in fwds: f.up()
    raise SystemExit(f"gave up on {what}")


LAYOUT = SRC_NS[len("layout:"):] if SRC_NS.startswith("layout:") else None
src, dst = Fwd(SRC_NS), Fwd(DST_NS, TO_AUTH)
if not LAYOUT:
    src.up()
dst.up()


def layout_blob(digest):
    import os
    return os.path.join(LAYOUT, "blobs", *digest.split(":", 1))
ACCEPT = ",".join(["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
                   "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"])


def get_manifest(ref):
    if LAYOUT:
        if ref.startswith("sha256:"):
            body = open(layout_blob(ref), "rb").read()
            return body, json.loads(body).get("mediaType", "application/vnd.oci.image.manifest.v1+json")
        idx = json.load(open(f"{LAYOUT}/index.json"))
        m = next(m for m in idx["manifests"] if m.get("annotations", {}).get("org.opencontainers.image.ref.name") in (ref, f"{REPO}:{ref}"))
        body = open(layout_blob(m["digest"]), "rb").read()
        return body, m["mediaType"]

    def go():
        c = src.conn(); c.request("GET", f"/v2/{SRC_REPO}/manifests/{ref}", headers={"Accept": ACCEPT}); r = c.getresponse(); b = r.read()
        if r.status != 200: raise SystemExit(f"manifest {ref}: {r.status}")
        return b, r.getheader("Content-Type")
    return retry([src], go, f"manifest {ref}")


def have(digest):
    def go():
        c = dst.conn(); c.request("HEAD", f"/v2/{REPO}/blobs/{digest}"); r = c.getresponse(); r.read(); return r.status == 200
    return retry([dst], go, f"head {digest[:19]}")


def fetch_range(digest, start, end):
    if LAYOUT:
        with open(layout_blob(digest), "rb") as fh:
            fh.seek(start)
            return fh.read(end - start + 1)

    def go():
        c = src.conn(); c.request("GET", f"/v2/{SRC_REPO}/blobs/{digest}", headers={"Range": f"bytes={start}-{end}"}); r = c.getresponse(); b = r.read()
        if r.status not in (200, 206): raise SystemExit(f"blob {digest[:19]}: {r.status}")
        if r.status == 200: b = b[start:end + 1]
        if len(b) != end - start + 1: raise http.client.IncompleteRead(b)
        return b
    return retry([src], go, f"get {digest[:19]} {start}")


def copy_blob(digest, size):
    if have(digest):
        print(f"  {digest[:19]} already there", flush=True); return
    loc = {"url": None}

    def start():
        c = dst.conn(); c.request("POST", f"/v2/{REPO}/blobs/uploads/", headers={"Content-Length": "0"}); r = c.getresponse(); r.read()
        if r.status != 202: raise SystemExit(f"upload start {r.status}")
        loc["url"] = r.getheader("Location")
    retry([dst], start, "start upload")
    offset = 0
    while offset < size:
        end = min(offset + CHUNK, size) - 1
        data = fetch_range(digest, offset, end)

        def patch():
            u = loc["url"].split("://", 1)[-1]; u = u[u.find("/"):] if "://" in loc["url"] else loc["url"]
            c = dst.conn(); c.request("PATCH", u, body=data, headers={"Content-Type": "application/octet-stream", "Content-Range": f"{offset}-{end}", "Content-Length": str(len(data))})
            r = c.getresponse(); r.read()
            if r.status != 202: raise SystemExit(f"patch {r.status}")
            loc["url"] = r.getheader("Location") or loc["url"]

        def resume_offset():
            u = loc["url"].split("://", 1)[-1]; u = u[u.find("/"):] if "://" in loc["url"] else loc["url"]
            c = dst.conn(); c.request("GET", u); r = c.getresponse(); r.read()
            rng = r.getheader("Range") or "0-0"
            return int(rng.split("-")[1]) + 1 if r.status == 204 and rng != "0-0" else 0

        try:
            patch()
            offset = end + 1
        except (OSError, http.client.HTTPException) as e:
            print(f"  patch at {offset}: {e}; resuming", flush=True)
            dst.up()
            offset = retry([dst], resume_offset, "upload status")
        print(f"  {digest[:19]} {offset >> 20}/{size >> 20} MB", flush=True)

    def finish():
        u = loc["url"]; u = u.split("://", 1)[-1][u.split("://", 1)[-1].find("/"):] if "://" in u else u
        sep = "&" if "?" in u else "?"
        c = dst.conn(); c.request("PUT", f"{u}{sep}digest={digest}", headers={"Content-Length": "0"}); r = c.getresponse(); r.read()
        if r.status != 201: raise SystemExit(f"finish {r.status}")
    retry([dst], finish, "finish")


def put_manifest(ref, body, ctype):
    def go():
        c = dst.conn(); c.request("PUT", f"/v2/{REPO}/manifests/{ref}", body=body, headers={"Content-Type": ctype}); r = c.getresponse(); r.read()
        if r.status != 201: raise SystemExit(f"put manifest {ref}: {r.status}")
    retry([dst], go, f"put {ref}")


index, itype = get_manifest(SRC_REF)
if SRC_REF.startswith("sha256:"):
    import hashlib
    if "sha256:" + hashlib.sha256(index).hexdigest() != SRC_REF:
        raise SystemExit(f"{SRC_REPO}@{SRC_REF} answered a manifest of another digest")
idx = json.loads(index)
# An image of one platform is a manifest, not an index: copy it as one.
for m in (idx.get("manifests", []) if "manifests" in idx else []):
    body, mtype = get_manifest(m["digest"])
    man = json.loads(body)
    for b in [man["config"], *man.get("layers", [])]:
        copy_blob(b["digest"], b["size"])
    put_manifest(m["digest"], body, mtype)
    print(f"manifest {m['digest'][:19]} {m.get('platform', {}).get('architecture', '?')}", flush=True)
if "manifests" not in idx:
    for b in [idx["config"], *idx.get("layers", [])]:
        copy_blob(b["digest"], b["size"])
put_manifest(TAG, index, itype)
print(f"done {REPO}:{TAG}")
src.down(); dst.down()
