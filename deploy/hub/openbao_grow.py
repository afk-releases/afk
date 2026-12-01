"""
OpenBao's raft disk grown by a `hub` delivery (AFK-9854), on the pattern
pg_grow.py follows for afk-pg (AFK-9571). install.sh runs it in both modes,
before `release openbao`:

  openbao_grow.py check CTX WANT     both modes, before anything changes: a
                                     size below the claim's is refused
  openbao_grow.py pending CTX WANT   prints `grow` where this run grows the
                                     claim, so install.sh can refuse a run
                                     that grows afk-pg's disks too
  openbao_grow.py remade CTX WANT TEMPLATE
                                     prints `remake` where the live claim
                                     template's size isn't WANT, read as
                                     quantities, so `2048Mi` is `2Gi` (AFK-9944)
  openbao_grow.py diff CTX WANT      diff: the lines of the change set, on
                                     stdout, after openbao's block
  openbao_grow.py apply CTX WANT     apply: the claim brought to WANT

WANT is the size the openbao release renders for its StatefulSet's claim
template `data` (`server.dataStorage.size`, hub.env's AFK_OPENBAO_STORAGE
where it names one). The claim, data-openbao-0, is the StatefulSet's, and
the StatefulSet's template can't change in place, so the claim is patched
here and install.sh makes the StatefulSet again around its running pod
(`--cascade=orphan`) for helm to take the new template.

Where the claim reaches the size within ONLINE_S, nothing stops. Where it
doesn't, the disk grows only detached, as a managed-csi disk on a system
pool does (the hub's Zot on 24 Oct 2026, afk-home on 3 Nov 2026), so the
StatefulSet goes to 0 until no VolumeAttachment holds the volume and it
reads the size (volume_detach.py), then back to 1: openbao-0's mount grows
the filesystem, it unseals itself, and its readiness probe (`bao status`)
reads ready only once unsealed. Session starts wait meanwhile, since each
signs in to OpenBao. Every way out after the stop scales it back to 1.

Each wait is bounded by the clock and each kubectl call by REQUEST_S and CALL_S (volume_detach.kubectl), so
`worst()` is what a grow can take; install.sh refuses a run that grows
afk-pg's disks too, so each fits the delivery Job's deadline with the
install's other steps. A timeout brings OpenBao back and fails the delivery,
saying what the claim and its attachment read.

AFK_OPENBAO_GROW_DETACH=always takes the detach whatever the claim reads,
for a proof on a cluster whose disks grow attached.

Standard library only.
"""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
import volume_detach  # noqa: E402
from volume_detach import quantity  # noqa: E402
from zot_grow import gb  # noqa: E402

NS, STS, POD, CLAIM = "openbao", "openbao", "openbao-0", "data-openbao-0"
POLL = 5
ONLINE_S = 300    # the claim grown attached, as most pools grow it: a copy's system pool took 234 s
GONE_S = 90       # openbao-0's pod gone after the scale to 0 (its grace is the chart's 10 s)
DETACHED_S = 300  # the disk detached and grown
BACK_S = 300      # openbao-0 made again, unsealed and ready, the claim at the size
SCALE_S = 60      # the scale back to 1, tried again until it answers
# A wait ends on the first poll past its bound, so it can run that poll's calls over, each at most CALL_S: the pod once while
# it goes, the attachments, the claim and its PV while it is down, the scale back, and the pod and the claim while it comes back.
GRACE_S = 7 * volume_detach.CALL_S


def worst():
    """Every wait at its bound, in seconds."""
    return ONLINE_S + GONE_S + DETACHED_S + SCALE_S + BACK_S


def kube(ctx, *args):
    return volume_detach.kubectl(ctx, *args, ns=NS)


def read(ctx, *args):
    out = kube(ctx, *args, "-o", "json")
    try:
        return json.loads(out.stdout) if out.returncode == 0 else None
    except ValueError:
        return None


claim = lambda ctx: read(ctx, "get", "pvc", CLAIM)
request = lambda c: quantity((((c.get("spec") or {}).get("resources") or {}).get("requests") or {}).get("storage")) or 0
capacity = lambda c: quantity(((c.get("status") or {}).get("capacity") or {}).get("storage")) or 0


def conditions(c):
    cs = (c.get("status") or {}).get("conditions") or []
    return "; ".join(f"{x.get('type')}: {x.get('message') or x.get('reason') or ''}".strip() for x in cs)


def ready(ctx):
    pod = read(ctx, "get", "pod", POD)
    if not pod or (pod.get("metadata") or {}).get("deletionTimestamp"):
        return False
    return any(x.get("type") == "Ready" and x.get("status") == "True" for x in (pod.get("status") or {}).get("conditions") or [])


def gone(ctx):
    out = kube(ctx, "get", "pod", POD, "-o", "name")
    return out.returncode != 0 and "NotFound" in out.stderr


until = lambda seconds, test: volume_detach.until(seconds, test, POLL)


def said(c):
    return f"{CLAIM} reads {gb(capacity(c))} of {gb(request(c))} ({conditions(c) or 'no condition'})" if c else f"{CLAIM} couldn't be read"


STOPS = (f"where it doesn't grow attached, OpenBao stops for at most {-(-(GONE_S + DETACHED_S + SCALE_S + BACK_S + GRACE_S) // 60)} minutes "
         "while its disk detaches, and comes back unsealed; session starts wait meanwhile")


def check(ctx, want):
    """A size below the claim's refused, before anything changes."""
    c = claim(ctx)
    if c and want < request(c):
        raise SystemExit(f"OpenBao's raft disk is {gb(request(c))} ({CLAIM}), and the release renders {gb(want)}: a claim never shrinks, "
                         "so nothing was changed. Set AFK_OPENBAO_STORAGE in hub.env to at least the claim's size")


def pending(ctx, want):
    """Whether this run grows the claim, or finishes a grow an earlier run left short."""
    c = claim(ctx)
    return bool(c) and (want > request(c) or capacity(c) < request(c))


def remade(template, want):
    """Whether the live claim template (as the API server keeps it) is at another size than want, so the StatefulSet is made again."""
    return bool(template) and quantity(template) != want


def diff(ctx, want, template, say):
    """The change set's lines: the grow, which the confirm may restart OpenBao for, and a grow an earlier run left short."""
    c = claim(ctx)
    if not c:
        return
    if want > request(c):
        # Its detail first, the claim and both sizes alone, which staging's proof compares; then the why.
        say(f"### afk-grow {NS} StatefulSet/{STS} {CLAIM} grows from {gb(request(c))} to {gb(want)}; "
            "OpenBao's raft disk grows, and its StatefulSet is made again around its running pod to carry the size")
        say(f"### afk-restart {NS} StatefulSet/{STS} OpenBao: its raft disk grows from {gb(request(c))} to {gb(want)}; {STOPS}")
    elif capacity(c) < request(c):
        say(f"### afk-unfinished {NS} StatefulSet/{STS} {CLAIM} reads {gb(capacity(c))} of {gb(request(c))}, which an earlier run left short: "
            f"the run grows it, and {STOPS}")
    elif remade(template, want):
        say(f"### afk-unfinished {NS} StatefulSet/{STS} its claim template reads {template}, which an earlier run left: "
            "the run makes the StatefulSet again around its running pod at the claim's size")


def apply(ctx, want, storage, say, force=False):
    """The claim at want (storage, as the release renders it), detaching its disk where it won't grow attached."""
    c = claim(ctx)
    if not c:
        return
    check(ctx, want)
    target = max(want, request(c))
    if want > request(c):
        say(f"• {CLAIM} grows from {gb(request(c))} to {gb(want)}")
        out = kube(ctx, "patch", "pvc", CLAIM, "--type", "merge", "-p", json.dumps({"spec": {"resources": {"requests": {"storage": storage}}}}))
        if out.returncode != 0:
            raise SystemExit(f"{CLAIM}'s request couldn't be patched, so nothing was stopped: {out.stderr.strip()[-300:]}")
    elif capacity(c) >= target and not force:
        return
    if not force:
        if until(ONLINE_S, lambda: capacity(claim(ctx) or {}) >= target):
            say(f"✓ {CLAIM} reads {gb(target)}, grown attached")
            return
    # The read comes with the cluster-base bundle (hub-bundle), which can run after this does (AFK-9571).
    if volume_detach.attachments(ctx, []) is None:
        raise SystemExit(f"{CLAIM} hasn't grown attached ({said(claim(ctx))}), and VolumeAttachments can't be read, so OpenBao wasn't stopped: "
                         "the cluster-base bundle gives the hub's deliverer that read (hub-bundle), then this delivery again")
    say(f"{CLAIM} hasn't grown attached, so OpenBao stops until no VolumeAttachment holds its disk: session starts wait meanwhile"
        if not force else "AFK_OPENBAO_GROW_DETACH=always: OpenBao stops until no VolumeAttachment holds its disk")
    pv = ((claim(ctx) or {}).get("spec") or {}).get("volumeName")
    held, error = None, None
    try:
        # Inside the try: a scale whose answer timed out may still have been applied, so the finally scales back either way.
        out = kube(ctx, "scale", f"statefulset/{STS}", "--replicas=0")
        if out.returncode != 0:
            error = f"StatefulSet {STS} couldn't be scaled to 0, so its disk wasn't grown: {out.stderr.strip()[-300:]}"
        elif not until(GONE_S, lambda: gone(ctx)):
            error = f"{POD} was still there {GONE_S} s after the scale to 0"
        else:
            def down():
                nonlocal pv, held
                c = claim(ctx)
                pv = ((c or {}).get("spec") or {}).get("volumeName") or pv
                held = volume_detach.attachments(ctx, [pv]) if pv else None
                return held == [] and bool(c) and volume_detach.disk_grown(ctx, c, target)
            if not until(DETACHED_S, down):
                error = f"{CLAIM}'s disk didn't detach and grow in {DETACHED_S} s: {volume_detach.said(held)}; {said(claim(ctx))}"
            else:
                say(f"✓ {CLAIM}'s disk is detached at the size: OpenBao starts again, and its mount grows the filesystem")
    finally:
        back = until(SCALE_S, lambda: kube(ctx, "scale", f"statefulset/{STS}", "--replicas=1").returncode == 0)
    if not back:
        raise SystemExit(f"StatefulSet {STS} couldn't be scaled back to 1: OpenBao is down until it is. " + (error or said(claim(ctx))))
    if error:
        until(BACK_S, lambda: ready(ctx))
        raise SystemExit(f"{error}. OpenBao was started again.")
    if not until(BACK_S, lambda: ready(ctx) and capacity(claim(ctx) or {}) >= target):
        raise SystemExit(f"{POD} didn't come back ready with its claim at the size in {BACK_S} s: {said(claim(ctx))}")
    say(f"✓ {POD} is back, unsealed, and {CLAIM} reads {gb(target)}")


if __name__ == "__main__":
    mode, ctx = sys.argv[1:3]
    storage = sys.argv[3] if len(sys.argv) > 3 else ""
    want = quantity(storage)
    if not want:
        raise SystemExit(f"openbao_grow.py: the release renders no size for OpenBao's raft disk ({storage!r})")
    say = lambda line: print(line, flush=True)
    if mode == "check":
        check(ctx, want)
    elif mode == "pending":
        if pending(ctx, want):
            print("grow")
    elif mode == "remade":
        if remade(sys.argv[4] if len(sys.argv) > 4 else "", want):
            print("remake")
    elif mode == "diff":
        diff(ctx, want, sys.argv[4] if len(sys.argv) > 4 else "", say)
    elif mode == "apply":
        apply(ctx, want, storage, say, force=os.environ.get("AFK_OPENBAO_GROW_DETACH") == "always")
    else:
        raise SystemExit(f"openbao_grow.py check, pending, remade, diff or apply, not {mode}")
