#!/usr/bin/env python3
"""
afk's release, published to a hub's own Zot by its `hub` delivery (AFK-638).

After a landing on afk, the cell that serves afk's client builds the
release's platform images and its cell chart into that cell's Zot, under
`release/` (src/lib/cells/release.ts). Install now writes the installation's
`hub/release.json`, naming each by digest and the name the hub's Zot gives
it, beside the values that name the same digests. Zot's push side is never
routed, so only this step, inside a judged delivery, publishes them:

  deploy/hub/publish-release.py <hub directory> diff    # print what isn't published yet
  deploy/hub/publish-release.py <hub directory> apply   # copy exactly that

diff prints, for each entry the hub's Zot doesn't hold at that digest,
  ### afk-publish <repository>:<tag> <digest> <the digest it holds now, or ->
which the helm target turns into the change set's image lines. apply copies
each such digest from the cell's Zot with zot-copy.py, then reads it back.

A copy that doesn't fit is refused, in diff as in apply (AFK-1817): the hub's
Zot filled once, and the copy runs before helm applies anything, so the
chart's own grow of zot-data would come too late. install.sh passes the size
the chart renders for it as AFK_ZOT_STORAGE. apply grows the claim to it
first and waits until its capacity reads it, stopping Zot where the disk
grows only detached (zot_grow.py). Both then weigh the blobs the hub's Zot
doesn't hold against what Zot's disk sidecar says is free
(templates/zot.yaml), plus any grow still to come, less a margin. Where the sidecar doesn't answer yet (a
chart from before it), the fit is said to be unchecked, not refused.
The hub's Zot is namespace `afk` on the hub's context; the cell's is
`afk-cell-<CELL_NAME>`, named by the release's `cell` (a directory under the
installation's cells/), which must be in the hub's cluster. The cell is
looked up only when something is left to copy, so a hub holding the whole
release never reads it.

A hub target with `release.from` (AFK-2146), whose release was built in a
cell of another cluster, has afk copy it before this runs, and is run with
AFK_RELEASE_FROM naming the source target. diff then prints the same lines,
for afk's copy, without weighing the fit (afk weighs it as it copies), and
apply finds everything held; anything still missing is afk's copy's failure,
never a cell to look up here.

  {"commit": "<afk sha>", "cell": "devsquad",
   "images": [{"from": "release/hub", "digest": "sha256:…", "to": "afk/hub", "tag": "<short>"}, …],
   "chart": {"from": "release/charts/afk-cell", "digest": "sha256:<manifest>", "to": "afk/charts/afk-cell", "tag": "0.1.26"}}

A signed release (AFK-1874) names each entry's cosign signature manifest as
its "signature", and the public key that verifies them as "key". Each
signature is copied as an entry of its own, from and to the same
repositories as its artefact, at cosign's tag for the artefact's digest
(sha256-<hex>.sig), so `cosign verify --key` reads it from the hub's Zot.

A release.json naming a "registry" in place of a "cell" (AFK-12421), as
pull-release.py writes one for an installation that pulls afk's published
releases, is copied from that registry, `host/prefix`, each entry's
release/<name> read as <prefix>/<name>, by digest with every platform: in
both modes, every image's and the chart's signature is checked first against
its key, which is trusted only where its fingerprint is the one docs/INSTALL.md
in this afk checkout gives (release_check.py), and is held to name the afk
commit "commits" names for it, which pull-release.py read from the public
repo's history at the pin (AFK-13939): this checkout is an archive, with no
history. apply fetches each entry into an OCI layout and copies it from there
with zot-copy.py.

  {"commit": "<afk sha>", "registry": "ghcr.io/afk-releases/afk", "key": "<PEM>",
   "commits": {"hub": "<afk sha>", …, "agent": "<afk sha>", "chart": "<afk sha>"},
   "images": [{"from": "release/hub", "digest": "sha256:…", "to": "afk/hub", "tag": "<short>", "signature": "sha256:…"}, …],
   "chart": {…}}

Standard library only, but for openssl where a registry is named.
"""
import http.client, json, os, re, shutil, socket, ssl, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
# -I leaves the script's own directory off the path, so its sibling is named,
# and no __pycache__ is left in the checkout it runs from.
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
from zot_grow import gb, quantity  # noqa: E402
import zot_grow  # noqa: E402
import zot_forward  # noqa: E402
import release_entries  # noqa: E402

INST, MODE = sys.argv[1:3]


def env_file(path):
    out = {}
    for line in open(path):
        m = re.match(r"^\s*([A-Z_][A-Z0-9_]*)=\"?([^\"#]*?)\"?\s*(#.*)?$", line)
        if m:
            out[m.group(1)] = m.group(2).strip()
    return out


release_file = os.path.join(INST, "release.json")
if not os.path.exists(release_file):
    sys.exit(0)
rel = json.load(open(release_file))
hub = env_file(os.path.join(INST, "hub.env"))
ctx = hub["AFK_KUBE_CONTEXT"]
RELEASE_FROM = os.environ.get("AFK_RELEASE_FROM", "")


def source_ns():
    """The namespace of the cell's Zot the release is copied from, which must be in the hub's cluster."""
    cell = env_file(os.path.join(INST, "..", "cells", rel["cell"], "cell.env"))
    if cell.get("CELL_KUBE_CONTEXT") != ctx:
        raise SystemExit(f"the release was built in {rel['cell']}, which isn't in this hub's cluster ({ctx}): publishing reaches both Zots through one context")
    return f"afk-cell-{cell['CELL_NAME']}"

# Each image and the chart, and a signed one's signature beside it (AFK-1874): release_entries.py, which
# release-copy.test.ts holds to releaseEntries in src/lib/delivery/release-copy.ts (AFK-4181).
try:
    entries = release_entries.entries(rel)
except ValueError as e:
    raise SystemExit(str(e))

# A release.json naming a registry (AFK-12421): its key, trusted by this checkout's INSTALL.md.
REGISTRY = rel.get("registry")
SOURCE = KEY = None
if REGISTRY:
    import release_check as rc  # noqa: E402
    import release_layout as rl  # noqa: E402
    import release_pull as rp  # noqa: E402
    if RELEASE_FROM:
        raise SystemExit("a release.json naming a registry is copied here, from that registry, never by afk's copy from a cell")
    SOURCE = rp.Registry(rp.split(REGISTRY)[0])
    try:
        KEY = rc.trusted_key(rel.get("key"), os.path.join(HERE, "..", "..", "docs", "INSTALL.md"))
    except rp.Refused as e:
        raise SystemExit(f"✗ refused: {e}")


def src_repo(e):
    """Where an entry is read in the named registry: release/<name> as <prefix>/<name>."""
    return f"{rp.split(REGISTRY)[1]}/{e['from'][len('release/'):]}"


def name_of(e):
    """An entry's name in "commits": afk/hub as hub, the cell chart as chart."""
    return "chart" if e["to"] == "afk/charts/afk-cell" else e["to"][len("afk/"):]


def signatures_hold():
    """Every image and the chart carry a signature by the key that names it, in the registry, for the afk commit
    release.json's "commits" names for it (AFK-13939); refuses the copy otherwise."""
    commits = rel.get("commits")
    if not isinstance(commits, dict):
        raise SystemExit("✗ refused: release.json names no afk commit each signature must name: run pull-release.py again to write it")
    for e in list(rel.get("images") or []) + ([rel["chart"]] if rel.get("chart") else []):
        signed_for(e, commits.get(name_of(e)))


def signed_for(e, want):
    """An entry carries a signature by the key that names it, for afk `want`; refuses the copy otherwise."""
    repo = src_repo(e)
    payloads, why = rc.key_signed(SOURCE, repo, e["digest"], KEY)
    if why:
        raise SystemExit(f"✗ refused: {why}")
    named = sorted({rc.commit_of(p) or "no commit" for p in payloads})
    if want not in named:
        raise SystemExit(f"✗ refused: {name_of(e)}: {repo}@{e['digest']} is signed for afk {', '.join(c[:12] for c in named)},"
                         f" not for afk {str(want)[:12]}, which release.json names for it")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


ACCEPT = ",".join(["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
                   "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"])


def zot_installed():
    """Whether the hub's Zot exists: a first install brings it with the chart."""
    return subprocess.run(["kubectl", "--context", ctx, "-n", "afk", "get", "service", "zot", "-o", "name"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def held():
    """What the hub's Zot holds at each entry's tag, by digest, through one port-forward: nothing before it is installed.
    A forward begun while a Recreate rollout has no Zot pod is started again until Zot answers (zot_forward.py)."""
    if not zot_installed():
        return {(e["to"], e["tag"]): None for e in entries}
    proc, port = zot_forward.open(ctx, "afk", "the hub's Zot")
    try:
        sslctx = ssl._create_unverified_context()
        out = {}
        for e in entries:
            c = http.client.HTTPSConnection("127.0.0.1", port, context=sslctx, timeout=60)
            c.request("HEAD", f"/v2/{e['to']}/manifests/{e['tag']}", headers={"Accept": ACCEPT + ",application/vnd.cncf.helm.config.v1+json"})
            r = c.getresponse(); r.read()
            # Held at 200, not held at 404; anything else is Zot not answering, never a line still to change (AFK-8519).
            if r.status not in (200, 404):
                raise SystemExit(f"the hub's Zot answered {r.status} for {e['to']}:{e['tag']}: it isn't answering")
            out[(e["to"], e["tag"])] = r.getheader("Docker-Content-Digest") if r.status == 200 else None
        return out
    finally:
        proc.terminate(); proc.wait()


MARGIN = 2 << 30   # room for uploads in flight and what Zot writes beside the blobs
say = lambda m: print(m, file=sys.stderr if MODE == "diff" else sys.stdout, flush=True)
capacity = lambda: zot_grow.capacity(ctx)


def disk():
    """What Zot's disk sidecar says of the volume, through a port-forward; None where it doesn't answer."""
    port = free_port()
    proc = subprocess.Popen(["kubectl", "--context", ctx, "-n", "afk", "port-forward", "svc/zot-disk", f"{port}:5001"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(15):
            try:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=10); c.request("GET", "/"); r = c.getresponse()
                d = json.loads(r.read()) if r.status == 200 else None
                return d if d and all(isinstance(d.get(k), int) for k in ("sizeBytes", "usedBytes", "availableBytes")) else None
            except (OSError, ValueError):
                if proc.poll() is not None:
                    return None
                time.sleep(1)
        return None
    finally:
        proc.terminate(); proc.wait()


class ZotReader:
    """Reads a Zot through its port-forward, on one kept-alive connection: a release names a few hundred blobs."""

    def __init__(self, port):
        self.port, self.conn = port, None

    def req(self, method, path, accept=None):
        for attempt in (0, 1):
            self.conn = self.conn or http.client.HTTPSConnection("127.0.0.1", self.port, context=ssl._create_unverified_context(), timeout=60)
            try:
                self.conn.request(method, path, headers={"Accept": accept} if accept else {})
                r = self.conn.getresponse()
                return r.status, r.read()
            except (OSError, http.client.HTTPException):
                self.conn.close(); self.conn = None
                if attempt:
                    raise


def zot_manifest(zot, ns):
    """Reads an entry's manifests from the cell's Zot in namespace ns."""
    def manifest(e, ref):
        status, body = zot.req("GET", f"/v2/{e['from']}/manifests/{ref}", ACCEPT + ",application/vnd.cncf.helm.config.v1+json")
        if status != 200:
            raise SystemExit(f"{ns}'s Zot doesn't hold {e['from']}@{ref[:19]}, which the release names")
        return json.loads(body)
    return manifest


def registry_manifest(e, ref):
    """Reads an entry's manifests from the registry the release names."""
    return json.loads(SOURCE.manifest(src_repo(e), ref)[0])


def blobs_named(todo, manifest):
    """Each blob the entries name, through every index's children, by digest with its size."""
    blobs = {}
    for e in todo:
        stack = [e["digest"]]
        while stack:
            m = manifest(e, stack.pop())
            stack += [x["digest"] for x in m.get("manifests", [])]
            for d in ([m["config"]] if m.get("config") else []) + m.get("layers", []):
                blobs[d["digest"]] = d.get("size", 0)
    return blobs


def fwd(ns):
    return zot_forward.open(ctx, ns, "the hub's Zot" if ns == "afk" else f"{ns}'s Zot")


def to_copy(todo):
    """The bytes of the blobs the entries name that the hub's Zot doesn't hold in any of their repositories."""
    procs = []
    try:
        if SOURCE:
            manifest = registry_manifest
        else:
            src_ns = source_ns()
            src, sport = fwd(src_ns)
            procs.append(src)
            manifest = zot_manifest(ZotReader(sport), src_ns)
        dst, dport = fwd("afk")
        procs.append(dst)
        blobs = blobs_named(todo, manifest)
        dest = ZotReader(dport)
        repos = sorted({e["to"] for e in entries})
        return sum(size for digest, size in blobs.items()
                   if not any(dest.req("HEAD", f"/v2/{r}/blobs/{digest}")[0] == 200 for r in repos))
    finally:
        for p in procs:
            p.terminate(); p.wait()


def fit(todo):
    """Refuses a copy that won't fit; says so where it can't be weighed."""
    want, have = quantity(os.environ.get("AFK_ZOT_STORAGE")), capacity()
    growth = max(0, want - have) if want and have else 0
    d = disk()
    need = to_copy(todo)
    if d is None:
        if need <= growth - MARGIN:
            say(f"✓ the copy fits on zot-data's grow alone: {gb(need)} of new blobs, {gb(growth)} more disk (its sidecar doesn't answer yet)")
        else:
            say(f"! the copy's {gb(need)} isn't weighed against Zot's free space: its disk sidecar doesn't answer yet")
        return
    free = d["availableBytes"] + growth
    grown = f", {gb(growth)} of it from zot-data's grow first" if growth else ""
    if need > free - MARGIN:
        raise SystemExit(f"the release's copy needs {gb(need)} of new blobs and the hub's Zot has {gb(free)} free{grown}, "
                         f"less a {gb(MARGIN)} margin: it won't fit. Make room first (zot.storage, zot.keepReleases) or "
                         "wait for retention to prune")
    say(f"✓ the copy fits: {gb(need)} of new blobs, {gb(free)} free{grown}")


now = held()
todo = [e for e in entries if now[(e["to"], e["tag"])] != e["digest"]]
if todo and SOURCE:
    signatures_hold()
if MODE == "diff":
    if todo and RELEASE_FROM:
        say(f"! afk copies these from the release's cell in {RELEASE_FROM}'s cluster before applying, and weighs the fit as it copies")
    elif todo and zot_installed():
        fit(todo)
    for e in todo:
        print(f"### afk-publish {e['to']}:{e['tag']} {e['digest']} {now[(e['to'], e['tag'])] or '-'}")
    sys.exit(0)
if MODE != "apply":
    raise SystemExit(f"mode is diff or apply, not {MODE}")
if todo and RELEASE_FROM and os.environ.get("AFK_RELEASE_AFTER") and not zot_installed():
    say(f"• the hub's Zot isn't installed yet: afk copies the release from {RELEASE_FROM}'s cluster once the chart brings it up")
    sys.exit(0)
if todo and RELEASE_FROM:
    raise SystemExit("the hub's Zot lacks " + ", ".join(f"{e['to']}:{e['tag']} at {e['digest'][:19]}" for e in todo)
                     + f" after afk's copy from {RELEASE_FROM}'s cluster: the delivery copies it before this runs")
if todo:
    zot_grow.grow(ctx, quantity(os.environ.get("AFK_ZOT_STORAGE")), os.environ.get("AFK_ZOT_STORAGE"), say)
    fit(todo)
for e in todo:
    print(f"• publishing {e['from']}@{e['digest'][:19]} as {e['to']}:{e['tag']}", flush=True)
    if SOURCE:
        # From the registry: fetched whole into a layout, each blob checked against its digest, then copied from there.
        lay = tempfile.mkdtemp(prefix="afk-pull-")
        try:
            rl.write_layout((SOURCE, src_repo(e), e["digest"]), lay, f"{e['to']}:{e['tag']}")
            subprocess.run([sys.executable, "-I", os.path.join(HERE, "..", "cell", "zot-copy.py"), f"layout:{lay}", "afk", e["to"], e["tag"], ctx], check=True)
        finally:
            shutil.rmtree(lay, ignore_errors=True)
        continue
    subprocess.run([sys.executable, "-I", os.path.join(HERE, "..", "cell", "zot-copy.py"), source_ns(), "afk", e["to"], e["tag"], ctx,
                    f"{e['from']}@{e['digest']}"], check=True)
left = [e for e in entries if held()[(e["to"], e["tag"])] != e["digest"]]
if left:
    raise SystemExit("the hub's Zot doesn't hold " + ", ".join(f"{e['to']}:{e['tag']} at {e['digest'][:19]}" for e in left))
print(f"✓ the hub's Zot holds afk {rel['commit'][:12]}'s release: " + ", ".join(f"{e['to']}:{e['tag']}" for e in entries))
