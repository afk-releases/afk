#!/usr/bin/env python3
"""
Whether a cell's Zot holds the agent's own image a chart names (AFK-4677),
for deploy/cell/install.sh before it installs that chart: the cell's Zot
syncs afk/** from its hub through the agent, so a chart whose agent can't
start can't get its image either. Read anonymously, as afk/ is open to
every reader, through the port-forward install.sh holds; never pushed to.

  deploy/cell/agent-image-held.py <zot url> <afk/agent:<tag>@<digest>> [signed]

Prints nothing and exits 0 where the index at that digest, every manifest
it names, each of their config and layers, and with `signed` its cosign
signature (sha256-<hex>.sig), are held. Otherwise prints the first one
missing and exits 1; 2 where the Zot can't be read. Standard library only.
"""
import hashlib, http.client, json, re, ssl, sys, urllib.parse

URL, REF = sys.argv[1], sys.argv[2]
SIGNED = len(sys.argv) > 3 and sys.argv[3] == "signed"
m = re.fullmatch(r"(afk/[a-z0-9][a-z0-9._-]{0,62}):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})@(sha256:[0-9a-f]{64})", REF)
if not m:
    print(f"{REF} is not an agent image by tag and digest"); sys.exit(1)
REPO, TAG, DIGEST = m.groups()
ACCEPT = ",".join(["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
                   "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"])
u = urllib.parse.urlsplit(URL)
# The tunnel is the cluster API's, which is verified; the Zot's own certificate names its hostname, not 127.0.0.1.
CTX = ssl._create_unverified_context()


def ask(method, path):
    c = http.client.HTTPSConnection(u.hostname, u.port or 443, context=CTX, timeout=60)
    try:
        c.request(method, f"/v2/{path}", headers={"Accept": ACCEPT})
        r = c.getresponse()
        body = r.read()
    except OSError as e:
        print(f"the cell's Zot couldn't be read: {e}"); sys.exit(2)
    finally:
        c.close()
    if r.status == 404:
        return None
    if r.status >= 300:
        print(f"reading {path} in the cell's Zot answered {r.status}"); sys.exit(2)
    return body


def manifest(digest):
    body = ask("GET", f"{REPO}/manifests/{digest}")
    if body is None:
        return None
    if "sha256:" + hashlib.sha256(body).hexdigest() != digest:
        print(f"{REPO}@{digest} reads as another digest"); sys.exit(1)
    return json.loads(body)


top = manifest(DIGEST)
if top is None:
    print(f"{REPO}@{DIGEST} is not in the cell's Zot"); sys.exit(1)
subs = []
if isinstance(top.get("manifests"), list):
    for e in top["manifests"]:
        d = str(e.get("digest", ""))
        got = manifest(d) if re.fullmatch(r"sha256:[0-9a-f]{64}", d) else None
        if got is None:
            print(f"{REPO}@{d}, which {REPO}@{DIGEST} names, is not in the cell's Zot"); sys.exit(1)
        subs.append((d, got))
else:
    subs.append((DIGEST, top))
for d, mf in subs:
    for b in [mf.get("config") or {}] + list(mf.get("layers") or []):
        bd = str(b.get("digest", ""))
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", bd) or ask("HEAD", f"{REPO}/blobs/{bd}") is None:
            print(f"{REPO}@{d}'s blob {bd or '(none)'} is not in the cell's Zot"); sys.exit(1)
if SIGNED:
    # cosign's tag, as signatureTag in src/lib/release-signing.ts names it; agent-image-held.test.ts holds the two together (AFK-4181).
    sig = f"sha256-{DIGEST[7:]}.sig"
    if ask("GET", f"{REPO}/manifests/{sig}") is None:
        print(f"{REPO}:{sig}, the signature of {REPO}@{DIGEST}, is not in the cell's Zot"); sys.exit(1)
