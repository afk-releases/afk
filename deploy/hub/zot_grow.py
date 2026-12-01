"""
The hub's zot-data grown before a release is copied onto it (AFK-1817), for
publish-release.py, kept apart so a test can drive it against a stand-in
kubectl (AFK-2491).

grow() patches the claim's request and waits for its capacity. Where Azure
won't grow the disk attached, it stops Zot, so the CSI driver grows the disk
detached. The claim's capacity can't follow then: a filesystem resize waits
for a pod to mount the volume (FileSystemResizePending, "Waiting for user to
(re-)start a pod"). So with Zot stopped it waits only for the disk itself,
the PV's capacity at the size, which the resizer writes once the controller
has grown the volume, unless the claim's allocatedResourceStatuses says the
controller is still at it or can't (`ControllerResize…`). The claim's
conditions say nothing: on 24 Oct FileSystemResizePending was set while
still attached, beside a NodeResizeError, and from Kubernetes 1.32
`Resizing` stays beside it until a pod mounts the volume (AFK-9854, read on
AKS 1.36.5). Then Zot starts again, and its mount finishes the filesystem's
resize, which the claim's capacity reads.

Zot starts again only once no VolumeAttachment holds the disk, too
(volume_detach.py, AFK-9571): where the disk grew while attached and the node
couldn't see it, as on 24 Oct, the PV reads the size as soon as Zot's pod is
gone, and a start before the disk detaches lands back on the old size.

Each wait is bounded by the clock, and each kubectl call by REQUEST_S and
CALL_S (volume_detach.kubectl), but `wait` and `rollout status`: their own
--timeout bounds their watch, which they open again until it, though not
their first read, so the process is bounded REQUEST_S past it too, and one
killed there has an unknown outcome.

Standard library only.
"""
import json, os, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import volume_detach  # noqa: E402
from volume_detach import quantity, until  # noqa: E402

POLL = 5
ONLINE_S = 300    # the claim grown attached
DETACHED_S = 900  # Zot stopped: the disk detached and grown
BACK_S = 300      # the filesystem grown with Zot back up
SCALE_S = 60      # the scale back to 1, tried again until it answers
WATCH_S = 300     # Zot's pod gone after the stop, and its rollout after the start

gb = lambda n: f"{n / 2**30:.1f} GB"
kube = lambda ctx, *args: volume_detach.kubectl(ctx, *args, ns="afk")


def claim(ctx):
    """The hub Zot's claim as JSON; None where it can't be read."""
    out = kube(ctx, "get", "pvc", "zot-data", "-o", "json")
    try:
        return json.loads(out.stdout) if out.returncode == 0 else None
    except ValueError:
        return None


def capacity(ctx, strict=True):
    """zot-data's capacity; None where there is no claim, or, unless strict, where it couldn't be read."""
    out = kube(ctx, "get", "pvc", "zot-data", "-o", "jsonpath={.status.capacity.storage}")
    if out.returncode == 0:
        return quantity(out.stdout)
    if strict and "NotFound" not in out.stderr:
        raise SystemExit(f"zot-data's size couldn't be read, so nothing was grown or copied: {out.stderr.strip()[-300:]}")
    return None


def scale(ctx, n):
    return kube(ctx, "scale", "deploy/zot", f"--replicas={n}").returncode == 0


volume_name = lambda c: ((c or {}).get("spec") or {}).get("volumeName")


def watched(ctx, *args):
    """A kubectl wait or rollout status, bounded by --timeout and the process REQUEST_S past it; whether it read done, False where it was killed."""
    cmd = ["kubectl", "--context", ctx, "-n", "afk", *args, f"--timeout={WATCH_S}s"]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=WATCH_S + volume_detach.REQUEST_S).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def conditions_said(conditions):
    return "; ".join(f"{x.get('type')}: {x.get('message') or x.get('reason') or ''}".strip() for x in conditions)


def wait_detached(ctx, want, say):
    """Zot stopped until zot-data's disk is detached at want; SystemExit, saying what the claim and its attachment read, where it isn't by DETACHED_S."""
    if not scale(ctx, 0):
        raise SystemExit("Deployment zot couldn't be scaled to 0, so zot-data's disk wasn't grown and nothing was copied")
    watched(ctx, "wait", "--for=delete", "pod", "-l", "app=zot")
    pv, held, conditions = None, None, []

    def down():
        nonlocal pv, held, conditions
        c = claim(ctx)
        if c:
            conditions = (c.get("status") or {}).get("conditions") or []
            pv = volume_name(c) or pv
        grown = bool(c) and volume_detach.disk_grown(ctx, c, want)
        held = volume_detach.attachments(ctx, [pv]) if pv else None
        return grown and held == []
    if until(DETACHED_S, down, POLL):
        say(f"✓ zot-data's disk is {gb(want)} and detached: Zot starts again, and its mount grows the filesystem")
        return
    said = conditions_said(conditions)
    raise SystemExit(f"zot-data's disk didn't reach {gb(want)} detached in 15 minutes: nothing was copied"
                     + (f" (the claim says {said}; {volume_detach.said(held)})" if said else f" ({volume_detach.said(held)})"))


def detach(ctx, want, say):
    """wait_detached, then Zot scaled back to 1 and rolled out, whatever the wait did; what stopped the grow goes with any failure to come back."""
    error = None
    try:
        # Inside the try: a scale to 0 whose answer timed out may still have been applied, so Zot is scaled back either way.
        wait_detached(ctx, want, say)
    except SystemExit as e:
        error = e
    finally:
        tail = f". {error}" if error else ""
        if not until(SCALE_S, lambda: scale(ctx, 1), POLL):
            raise SystemExit("Deployment zot couldn't be scaled back to 1: the hub's Zot is down until it is, and nothing was copied" + tail)
        if not watched(ctx, "rollout", "status", "deploy/zot"):
            raise SystemExit(f"Zot was scaled back to 1, but its rollout wasn't read ready in {WATCH_S} s, so whether it is up is unknown: nothing was copied" + tail)
    if error:
        raise error


def grow(ctx, want, storage, say):
    """zot-data grown to want (storage, as the chart renders it) before anything is copied, and its filesystem with it."""
    have = capacity(ctx)
    if not want or not have or want <= have:
        return
    say(f"• zot-data grows from {gb(have)} to {gb(want)} before the copy: the chart's own grow comes after it")
    out = kube(ctx, "patch", "pvc", "zot-data", "--type", "merge", "-p", json.dumps({"spec": {"resources": {"requests": {"storage": storage}}}}))
    if out.returncode != 0:
        raise SystemExit(f"zot-data's request couldn't be patched, so nothing was stopped or copied: {out.stderr.strip()[-300:]}")
    if until(ONLINE_S, lambda: (capacity(ctx, False) or 0) >= want, POLL):
        say(f"✓ zot-data reads {gb(want)}"); return
    # The read comes with the cluster-base bundle (hub-bundle), which can run after this does (AFK-9571).
    if volume_detach.attachments(ctx, []) is None:
        raise SystemExit("zot-data hasn't grown while attached, and VolumeAttachments can't be read, so Zot wasn't stopped and nothing was copied: "
                         "the cluster-base bundle gives the hub's deliverer that read (hub-bundle), then this delivery again")
    say("zot-data hasn't grown while attached, so Zot stops while its disk grows: nodes can't pull the hub's images meanwhile")
    detach(ctx, want, say)
    if until(BACK_S, lambda: (capacity(ctx, False) or 0) >= want, POLL):
        say(f"✓ zot-data reads {gb(want)}"); return
    raise SystemExit(f"zot-data's disk grew to {gb(want)}, but its filesystem didn't read it in 5 minutes with Zot back up: nothing was copied")
