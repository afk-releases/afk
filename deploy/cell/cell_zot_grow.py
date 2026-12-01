"""
The cell Zot's disk grown by a fence delivery (AFK-10765), on the pattern
openbao_grow.py follows for the hub's OpenBao. install.sh runs it in a
delivery, before `release afk-cell`:

  cell_zot_grow.py rendered          the size the afk-cell release renders
                                     for claim zot-data, from the rendered
                                     chart on stdin; nothing where it has none
  cell_zot_grow.py check CTX NS WANT both modes, before anything changes: a
                                     size below the claim's is refused
  cell_zot_grow.py diff CTX NS WANT  diff: the lines of the change set, on
                                     stdout, after afk-cell's block
  cell_zot_grow.py apply CTX NS WANT apply: the claim brought to WANT, before
                                     helm, which then finds it at the size

WANT is the chart's `zot.storage`, as the cell's values give it. The claim,
zot-data, is the afk-cell release's own, and Deployment zot (one replica,
Recreate) mounts it.

Where the claim reaches the size within ONLINE_S, nothing stops. Where it
doesn't, the disk grows only detached, as a managed-csi disk on a system
pool does (the hub's Zot on 24 Oct 2026, afk-home on 3 Nov 2026), so Zot
goes to 0 until no VolumeAttachment holds the volume and the disk itself
reads the size, then back to 1: its mount grows the filesystem. The cell's
pushes and pulls wait meanwhile, and so do the starts of pods whose images
aren't on their node. Every way out after the stop scales it back to 1.
The disk is read as the hub's grows read theirs (volume_detach.disk_grown and
volume_detach.attachments in deploy/hub), so they grow alike.

Each wait is bounded by the clock and each kubectl call by REQUEST_S and CALL_S (volume_detach.kubectl), so
`worst()` is what a grow can take, inside the delivery Job's deadline with
the install's other steps. A timeout brings Zot back and fails the delivery,
saying what the claim and its attachment read.

AFK_CELL_ZOT_GROW_DETACH=always takes the detach whatever the claim reads,
for a proof on a cluster whose disks grow attached.

Standard library only.
"""
import json, os, re, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hub"))
sys.dont_write_bytecode = True
import volume_detach  # noqa: E402
from volume_detach import quantity  # noqa: E402
from zot_grow import gb  # noqa: E402

DEPLOY, CLAIM, APP = "zot", "zot-data", "zot"
POLL = 5
ONLINE_S = 300    # the claim grown attached, as most pools grow it: a copy's system pool took 234 s
GONE_S = 90       # Zot's pod gone after the scale to 0 (its grace is Kubernetes' 30 s)
DETACHED_S = 300  # the disk detached and grown
BACK_S = 300      # Zot made again and ready, the claim at the size
SCALE_S = 60      # the scale back to 1, tried again until it answers
# A wait ends on the first poll past its bound, so it can run that poll's calls over, each at most CALL_S: Zot's pods once
# while it goes, the attachments, the claim and its PV while it is down, the scale back, and the pods and the claim while it comes back.
GRACE_S = 7 * volume_detach.CALL_S


def worst():
    """Every wait at its bound, in seconds."""
    return ONLINE_S + GONE_S + DETACHED_S + SCALE_S + BACK_S


def kube(ctx, ns, *args):
    return volume_detach.kubectl(ctx, *args, ns=ns)


def read(ctx, ns, *args):
    out = kube(ctx, ns, *args, "-o", "json")
    try:
        return json.loads(out.stdout) if out.returncode == 0 else None
    except ValueError:
        return None


def claim(ctx, ns, strict=False):
    """The claim as JSON; None where there is none, or, unless strict, where it couldn't be read."""
    out = kube(ctx, ns, "get", "pvc", CLAIM, "-o", "json")
    if out.returncode != 0:
        if strict and "NotFound" not in out.stderr:
            raise SystemExit(f"{CLAIM} couldn't be read, so nothing was changed: {out.stderr.strip()[-300:]}")
        return None
    try:
        return json.loads(out.stdout)
    except ValueError:
        return None


request = lambda c: quantity((((c.get("spec") or {}).get("resources") or {}).get("requests") or {}).get("storage")) or 0
capacity = lambda c: quantity(((c.get("status") or {}).get("capacity") or {}).get("storage")) or 0


def conditions(c):
    cs = (c.get("status") or {}).get("conditions") or []
    return "; ".join(f"{x.get('type')}: {x.get('message') or x.get('reason') or ''}".strip() for x in cs)


def pods(ctx, ns):
    """Zot's pods, each as its name and whether it is ready; None where they can't be read."""
    got = read(ctx, ns, "get", "pod", "-l", f"app={APP}")
    if got is None:
        return None
    return [((p.get("metadata") or {}).get("name"),
             not (p.get("metadata") or {}).get("deletionTimestamp")
             and any(x.get("type") == "Ready" and x.get("status") == "True" for x in (p.get("status") or {}).get("conditions") or []))
            for p in got.get("items") or []]


def ready(ctx, ns):
    ps = pods(ctx, ns)
    return bool(ps) and any(r for _, r in ps)


def gone(ctx, ns):
    return pods(ctx, ns) == []


until = lambda seconds, test: volume_detach.until(seconds, test, POLL)


def said(c):
    return f"{CLAIM} reads {gb(capacity(c))} of {gb(request(c))} ({conditions(c) or 'no condition'})" if c else f"{CLAIM} couldn't be read"


STOPS = (f"where it doesn't grow attached, Zot stops for at most {-(-(GONE_S + DETACHED_S + SCALE_S + BACK_S + GRACE_S) // 60)} minutes while its disk detaches; "
         "pushes and pulls through the cell's Zot wait meanwhile, and so do session, environment and check starts whose images aren't on their node")


def rendered(text):
    """The storage the rendered chart gives claim zot-data; None where it renders none."""
    for doc in re.split(r"(?m)^---\s*$", text):
        if re.search(r"(?m)^kind:\s*PersistentVolumeClaim\s*$", doc) and re.search(rf"(?m)^  name:\s*{CLAIM}\s*$", doc):
            m = re.search(r"(?m)^\s+storage:\s*[\"']?([0-9]+(?:Ki|Mi|Gi|Ti|k|M|G|T)?)[\"']?\s*$", doc)
            return m.group(1) if m else None
    return None


def check(ctx, ns, want):
    """A size below the claim's refused, before anything changes."""
    c = claim(ctx, ns, strict=True)
    if c and want < request(c):
        raise SystemExit(f"The cell Zot's disk is {gb(request(c))} ({CLAIM}), and the cell's values give {gb(want)}: a claim never shrinks, "
                         "so nothing was changed. Set zot.storage in the cell's values to at least the claim's size")


def diff(ctx, ns, want, say):
    """The change set's lines: the grow, which the confirm may stop Zot for, and a grow an earlier run left short."""
    c = claim(ctx, ns, strict=True)
    if not c:
        return
    if want > request(c):
        # Its detail first, the claim and both sizes alone; then the why. Its kind is the claim's, which a fence step's changes gate keeps for the user.
        say(f"### afk-grow {ns} PersistentVolumeClaim/{CLAIM} {CLAIM} grows from {gb(request(c))} to {gb(want)}; "
            "the cell Zot's disk grows before the cell's release, which then finds it at the size")
        say(f"### afk-restart {ns} Deployment/{DEPLOY} the cell's Zot: its disk grows from {gb(request(c))} to {gb(want)}; {STOPS}")
    elif capacity(c) < request(c):
        say(f"### afk-unfinished {ns} PersistentVolumeClaim/{CLAIM} {CLAIM} reads {gb(capacity(c))} of {gb(request(c))}, which an earlier run left short: "
            f"the run grows it, and {STOPS}")


def apply(ctx, ns, want, storage, say, force=False):
    """The claim at want (storage, as the chart renders it), detaching its disk where it won't grow attached."""
    c = claim(ctx, ns, strict=True)
    if not c:
        return
    check(ctx, ns, want)
    target = max(want, request(c))
    if want > request(c):
        say(f"• {CLAIM} grows from {gb(request(c))} to {gb(want)}")
        out = kube(ctx, ns, "patch", "pvc", CLAIM, "--type", "merge", "-p", json.dumps({"spec": {"resources": {"requests": {"storage": storage}}}}))
        if out.returncode != 0:
            raise SystemExit(f"{CLAIM}'s request couldn't be patched, so nothing was stopped: {out.stderr.strip()[-300:]}")
    elif capacity(c) >= target and not force:
        return
    if not force:
        if until(ONLINE_S, lambda: capacity(claim(ctx, ns) or {}) >= target):
            say(f"✓ {CLAIM} reads {gb(target)}, grown attached")
            return
    if volume_detach.attachments(ctx, []) is None:
        raise SystemExit(f"{CLAIM} hasn't grown attached ({said(claim(ctx, ns))}), and VolumeAttachments can't be read, so Zot wasn't stopped: "
                         "the cell's deliverer reads them, so read why with its kubeconfig, then this delivery again")
    say(f"{CLAIM} hasn't grown attached, so Zot stops until no VolumeAttachment holds its disk: the cell's pushes and pulls wait meanwhile"
        if not force else "AFK_CELL_ZOT_GROW_DETACH=always: Zot stops until no VolumeAttachment holds its disk")
    pv, held, error = None, None, None
    try:
        # Inside the try: a scale whose answer timed out may still have been applied, so the finally scales back either way.
        out = kube(ctx, ns, "scale", f"deployment/{DEPLOY}", "--replicas=0")
        if out.returncode != 0:
            error = f"Deployment {DEPLOY} couldn't be scaled to 0, so its disk wasn't grown: {out.stderr.strip()[-300:]}"
        elif not until(GONE_S, lambda: gone(ctx, ns)):
            error = f"Zot's pod was still there {GONE_S} s after the scale to 0"
        else:
            def down():
                nonlocal pv, held
                c = claim(ctx, ns)
                pv = ((c or {}).get("spec") or {}).get("volumeName") or pv
                held = volume_detach.attachments(ctx, [pv]) if pv else None
                return held == [] and bool(c) and volume_detach.disk_grown(ctx, c, target)
            if not until(DETACHED_S, down):
                error = f"{CLAIM}'s disk didn't detach and grow in {DETACHED_S} s: {volume_detach.said(held)}; {said(claim(ctx, ns))}"
            else:
                say(f"✓ {CLAIM}'s disk is detached at the size: Zot starts again, and its mount grows the filesystem")
    finally:
        back = until(SCALE_S, lambda: kube(ctx, ns, "scale", f"deployment/{DEPLOY}", "--replicas=1").returncode == 0)
    if not back:
        raise SystemExit(f"Deployment {DEPLOY} couldn't be scaled back to 1: the cell's Zot is down until it is. " + (error or said(claim(ctx, ns))))
    if error:
        until(BACK_S, lambda: ready(ctx, ns))
        raise SystemExit(f"{error}. Zot was started again.")
    if not until(BACK_S, lambda: ready(ctx, ns) and capacity(claim(ctx, ns) or {}) >= target):
        raise SystemExit(f"Zot didn't come back ready with its claim at the size in {BACK_S} s: {said(claim(ctx, ns))}")
    say(f"✓ Zot is back, and {CLAIM} reads {gb(target)}")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "rendered":
        print(rendered(sys.stdin.read()) or "")
        raise SystemExit(0)
    ctx, ns = sys.argv[2:4]
    storage = sys.argv[4] if len(sys.argv) > 4 else ""
    want = quantity(storage)
    if not want:
        raise SystemExit(f"cell_zot_grow.py: the cell's chart renders no size for its Zot's disk ({storage!r})")
    say = lambda line: print(line, flush=True)
    if mode == "check":
        check(ctx, ns, want)
    elif mode == "diff":
        diff(ctx, ns, want, say)
    elif mode == "apply":
        apply(ctx, ns, want, storage, say, force=os.environ.get("AFK_CELL_ZOT_GROW_DETACH") == "always")
    else:
        raise SystemExit(f"cell_zot_grow.py rendered, check, diff or apply, not {mode}")
