"""
Whether a VolumeAttachment still holds a volume (AFK-9571), and whether the
disk under a claim has grown (AFK-9945), for the grows of the hub's Zot,
afk-pg and OpenBao and of a cell's Zot (zot_grow.py, pg_grow.py,
openbao_grow.py, deploy/cell/cell_zot_grow.py), kept apart so each waits the
same way and a test can drive it against a stand-in kubectl.

Where Azure grows a managed-csi disk only detached, the claim's capacity says
nothing about whether it has: on 24 Oct 2026 the hub's Zot read the disk at
the new size while it was still attached, beside FileSystemResizePending, and
the node kept reading the old size until the disk detached. A pod made again
before the attach-detach controller has let go of the disk lands back on the
same attachment. So a stop for a grow waits until no VolumeAttachment names
the volume, never on the volume's capacity alone.

VolumeAttachments are cluster-scoped and named by a hash, so this lists them:
the hub's deliverer may get and list them (deploy/cluster-base/
hub-deliverer-volumes.yaml) and nothing else of them.

Where the claim can't follow, the disk's own size is the PV's capacity,
which the resizer writes once the controller has grown the volume, unless the
claim's allocatedResourceStatuses says the controller is still at it or can't
(`ControllerResize…`). The claim's conditions say nothing: from Kubernetes
1.32 `Resizing` stays beside FileSystemResizePending until a pod mounts the
volume (AFK-9854, read on AKS 1.36.5).

Each kubectl call through kubectl() is bounded by REQUEST_S, each request
by --request-timeout and the process by CALL_S, and until() by the clock, so
a wait ends at most one poll's calls past its bound. The flag alone isn't
enough: against an API server that never answers, kubectl 1.36 with
`--request-timeout=10s` and a cold discovery cache retried discovery for
50 s before it gave up (AFK-9945).

Standard library only.
"""
import json, re, subprocess, time

REQUEST_S = 10        # each kubectl request's own bound (--request-timeout)
# Each kubectl process's, past which it is killed: one request given up at REQUEST_S, and 5 s for kubectl's start-up and
# its read of the kubeconfig and the discovery cache, which take well under a second; short of the 50 s a cold discovery
# cache's retries ran to against a server that never answered.
CALL_S = REQUEST_S + 5
UNITS = {"": 1, "k": 10**3, "M": 10**6, "G": 10**9, "T": 10**12, "Ki": 2**10, "Mi": 2**20, "Gi": 2**30, "Ti": 2**40}


def quantity(q):
    """A Kubernetes storage quantity ("64Gi") in bytes; None where there is none."""
    m = re.match(r"^(\d+)(Ki|Mi|Gi|Ti|k|M|G|T)?$", (q or "").strip())
    return int(m.group(1)) * UNITS[m.group(2) or ""] if m else None


def kubectl(ctx, *args, ns=None):
    """A kubectl call in ctx, in namespace ns where named, bounded by REQUEST_S and CALL_S; exit 124 where it was killed."""
    cmd = ["kubectl", "--context", ctx, f"--request-timeout={REQUEST_S}s", *(["-n", ns] if ns else []), *args]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=CALL_S)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 124, "", f"kubectl didn't answer in {CALL_S} s")


def until(seconds, test, poll=5):
    """test() polled every poll seconds until it holds or seconds have passed, by the clock; its last value."""
    end = time.monotonic() + seconds
    got = test()
    while not got and time.monotonic() < end:
        time.sleep(max(0, min(poll, end - time.monotonic())))
        got = test()
    return got


def controller_resizing(c):
    """Whether the claim says the controller is still growing its volume, or can't (allocatedResourceStatuses, AFK-9854)."""
    status = (((c or {}).get("status") or {}).get("allocatedResourceStatuses") or {}).get("storage") or ""
    return str(status).startswith("ControllerResize")


def field(o, *keys):
    """o's value at keys, each a level down; None where a level is missing."""
    for k in keys:
        o = o.get(k) if isinstance(o, dict) else None
    return o


def disk_grown(ctx, c, want):
    """Whether the disk under claim c has reached want bytes, whatever its filesystem reads: the claim's capacity, else the PV's while the controller isn't at it."""
    if (quantity(field(c, "status", "capacity", "storage")) or 0) >= want:
        return True
    pv = field(c, "spec", "volumeName")
    if controller_resizing(c) or not pv:
        return False
    out = kubectl(ctx, "get", "pv", pv, "-o", "jsonpath={.spec.capacity.storage}")
    return out.returncode == 0 and (quantity(out.stdout) or 0) >= want


def attachments(ctx, pvs):
    """Each VolumeAttachment naming one of pvs, as `<pv> on <node>`; None where they couldn't be read."""
    out = kubectl(ctx, "get", "volumeattachments", "-o", "json")
    if out.returncode != 0:
        return None
    try:
        items = json.loads(out.stdout).get("items") or []
    except ValueError:
        return None
    held = []
    for va in items:
        spec = va.get("spec") or {}
        pv = (spec.get("source") or {}).get("persistentVolumeName")
        if pv in pvs:
            held.append(f"{pv} on {spec.get('nodeName') or 'no node'}")
    return held


def said(held):
    """What the attachments read, for a timeout's message."""
    if held is None:
        return "its VolumeAttachments couldn't be read"
    return "VolumeAttachment " + ", ".join(held) + " still held it" if held else "no VolumeAttachment held it"
