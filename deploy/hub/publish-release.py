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

Standard library only.
"""
import http.client, json, os, re, socket, ssl, subprocess, sys, time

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


def to_copy(todo):
    """The bytes of the blobs the entries name that the hub's Zot doesn't hold in any of their repositories."""
    def fwd(ns):
        return zot_forward.open(ctx, ns, "the hub's Zot" if ns == "afk" else f"{ns}'s Zot")

    conns = {}

    def req(port, method, path, accept=None):
        """One kept-alive connection per Zot: a release names a few hundred blobs."""
        for attempt in (0, 1):
            c = conns.get(port) or conns.setdefault(port, http.client.HTTPSConnection("127.0.0.1", port, context=ssl._create_unverified_context(), timeout=60))
            try:
                c.request(method, path, headers={"Accept": accept} if accept else {})
                r = c.getresponse(); body = r.read()
                return r.status, body
            except (OSError, http.client.HTTPException):
                c.close(); conns.pop(port, None)
                if attempt:
                    raise

    src_ns = source_ns()
    src, sport = fwd(src_ns)
    dst, dport = fwd("afk")
    try:
        blobs = {}
        for e in todo:
            stack = [e["digest"]]
            while stack:
                ref = stack.pop()
                status, body = req(sport, "GET", f"/v2/{e['from']}/manifests/{ref}", ACCEPT + ",application/vnd.cncf.helm.config.v1+json")
                if status != 200:
                    raise SystemExit(f"{src_ns}'s Zot doesn't hold {e['from']}@{ref[:19]}, which the release names")
                m = json.loads(body)
                stack += [x["digest"] for x in m.get("manifests", [])]
                for d in ([m["config"]] if m.get("config") else []) + m.get("layers", []):
                    blobs[d["digest"]] = d.get("size", 0)
        repos = sorted({e["to"] for e in entries})
        missing = 0
        for digest, size in blobs.items():
            if not any(req(dport, "HEAD", f"/v2/{r}/blobs/{digest}")[0] == 200 for r in repos):
                missing += size
        return missing
    finally:
        for p in (src, dst):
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
    subprocess.run([sys.executable, "-I", os.path.join(HERE, "..", "cell", "zot-copy.py"), source_ns(), "afk", e["to"], e["tag"], ctx,
                    f"{e['from']}@{e['digest']}"], check=True)
left = [e for e in entries if held()[(e["to"], e["tag"])] != e["digest"]]
if left:
    raise SystemExit("the hub's Zot doesn't hold " + ", ".join(f"{e['to']}:{e['tag']} at {e['digest'][:19]}" for e in left))
print(f"✓ the hub's Zot holds afk {rel['commit'][:12]}'s release: " + ", ".join(f"{e['to']}:{e['tag']}" for e in entries))
