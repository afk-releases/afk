"""
afk-pg's disks grown by a `hub` delivery, where its pool grows a disk only
detached too (AFK-9571). install.sh runs it in both modes:

  pg_grow.py resume CTX NS CLUSTER       apply, before helm: a pause an earlier
                                         run left is lifted, and said
  pg_grow.py diff CTX NS CLUSTER DATA WAL INSTANCES
                                         diff: the lines of the change set, on
                                         stdout, for the sizes the chart renders
  pg_grow.py apply CTX NS CLUSTER        apply, after helm: every claim brought
                                         to the Cluster's size

CloudNativePG patches each instance's claims once the Cluster's size grows.
Where a claim reaches the size within ONLINE_S, nothing stops. Where one
doesn't, its disk grows only detached, or grew attached where the node can't
see it, as the hub's Zot did on 24 Oct 2026 (zot_grow.py). Then each instance
with a short claim goes down alone until no VolumeAttachment holds its disks
and they read the size, and comes back, its mount growing the filesystem.
Instances already down go first, then replicas one at a time, then the
primary, after a switchover to a ready, streaming replica; two never go down
at once.

An instance is held down by pausing the Cluster's reconciliation
(`cnpg.io/reconciliationLoop: disabled`) and deleting its pod: while paused,
CloudNativePG 1.30.1 makes no pod and fails nothing over, and on resume it
makes the missing pod again from its claims. Hibernation would stop every
instance at once, and a pod deleted unpaused is made again at once, landing
back on the same attachment. Failover stays paused for at most HELD_S and
RESUME_S. The pause is made inside the try whose finally lifts it, since a
pause whose answer timed out may still have been applied, and the lift is
tried again for RESUME_S until a read of the Cluster shows no pause. A run
that still leaves it on says which instance it holds down: where the Cluster
has one, that is the board's database, so no delivery can start to lift it,
and the words give the kubectl to lift it by hand. `resume` lifts one a
killed run left, since helm's three-way merge keeps an annotation kubectl set.

Each wait is bounded by the clock, and each kubectl call by REQUEST_S and CALL_S (volume_detach.kubectl), so a
wait ends at most one poll's calls past its bound; their sum,
`worst(instances)`, fits inside the delivery Job's deadline with the
install's other steps. A timeout brings the
instance back and fails the delivery, saying what its claims and attachments
read, whether afk-pg is still paused, and which claims are short.

AFK_PG_GROW_DETACH=always detaches every instance whatever its claims read,
for a proof on a cluster whose disks grow attached.

Standard library only.
"""
import json, os, sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
import volume_detach  # noqa: E402
from volume_detach import quantity  # noqa: E402
from zot_grow import gb  # noqa: E402

PAUSE = "cnpg.io/reconciliationLoop"
POLL = 5
ONLINE_S = 300   # each claim grown attached, as most pools grow them: a copy's system pool took 234 s (AFK-9854)
GONE_S = 240     # a pod's delete: CloudNativePG's smart shutdown (180 s), then fast
DETACHED_S = 300  # the instance down: its disks detached and grown
BACK_S = 240     # its pod made again and ready, the claims at the size
HEALTHY_S = 120  # every instance ready, and a replica streaming, before the next goes
SWITCH_S = 120   # the switchover of the primary
RESUME_S = 30    # the pause lifted, tried again until a read shows none: what the Job's hour leaves each of two instances
HELD_S = GONE_S + DETACHED_S
# A wait ends on the first poll past its bound, so it can run that poll's calls over, each at most CALL_S. While failover is
# paused: the pause and the delete, the pods once while the pod goes, then the attachments, the claims and each claim's PV
# (data and WAL) while it is down, and the lift and its read. A stop adds the pods and the claims while it comes back.
HELD_GRACE_S = 9 * volume_detach.CALL_S
GRACE_S = HELD_GRACE_S + 2 * volume_detach.CALL_S
ROLES = {"PG_DATA": "data", "PG_WAL": "WAL"}


def worst(instances):
    """Every wait at its bound, in seconds: per instance the others' ready wait, its stop, its detach, the lift and its return; for the primary, the wait for a streaming replica and the switchover."""
    return ONLINE_S + instances * (GONE_S + DETACHED_S + RESUME_S + BACK_S + HEALTHY_S) + (HEALTHY_S + SWITCH_S if instances > 1 else 0)


def kube(ctx, ns, *args):
    return volume_detach.kubectl(ctx, *args, ns=ns)


def read(ctx, ns, *args):
    out = kube(ctx, ns, *args, "-o", "json")
    try:
        return json.loads(out.stdout) if out.returncode == 0 else None
    except ValueError:
        return None


cluster = lambda ctx, ns, name: read(ctx, ns, "get", "cluster", name)
paused = lambda c: ((c.get("metadata") or {}).get("annotations") or {}).get(PAUSE) == "disabled"
label = lambda o, k: ((o.get("metadata") or {}).get("labels") or {}).get(k)
oname = lambda o: (o.get("metadata") or {}).get("name")


def wanted(c):
    """Each role's size on the Cluster, in bytes."""
    spec = c.get("spec") or {}
    out = {"PG_DATA": quantity((spec.get("storage") or {}).get("size"))}
    if spec.get("walStorage"):
        out["PG_WAL"] = quantity(spec["walStorage"].get("size"))
    return {r: v for r, v in out.items() if v}


def claims(ctx, ns, name):
    got = read(ctx, ns, "get", "pvc", "-l", f"cnpg.io/cluster={name}")
    return (got or {}).get("items") or []


def capacity(pvc):
    return quantity(((pvc.get("status") or {}).get("capacity") or {}).get("storage")) or 0


def short(want, pvcs):
    """The claims below their role's size, each with its instance."""
    return [p for p in pvcs if label(p, "cnpg.io/pvcRole") in want and capacity(p) < want[label(p, "cnpg.io/pvcRole")]]


def pods(ctx, ns, name):
    got = read(ctx, ns, "get", "pods", "-l", f"cnpg.io/cluster={name}")
    return {label(p, "cnpg.io/instanceName") or oname(p): p for p in (got or {}).get("items") or [] if label(p, "cnpg.io/podRole") in (None, "instance")}


def ready(pod):
    if not pod or (pod.get("metadata") or {}).get("deletionTimestamp"):
        return False
    return any(x.get("type") == "Ready" and x.get("status") == "True" for x in (pod.get("status") or {}).get("conditions") or [])


def instances(c, pvcs):
    names = set((c.get("status") or {}).get("instanceNames") or [])
    names |= {label(p, "cnpg.io/instanceName") for p in pvcs if label(p, "cnpg.io/instanceName")}
    return sorted(names)


def told(pvcs, want):
    """Short claims as a line: which, and what each reads."""
    return ", ".join(f"{oname(p)} at {gb(capacity(p))} of {gb(want[label(p, 'cnpg.io/pvcRole')])}" for p in pvcs) or "none"


def conditions(pvc):
    cs = (pvc.get("status") or {}).get("conditions") or []
    return "; ".join(f"{x.get('type')}: {x.get('message') or x.get('reason') or ''}".strip() for x in cs)


def set_pause(ctx, ns, name, on):
    arg = f"{PAUSE}=disabled" if on else f"{PAUSE}-"
    return kube(ctx, ns, "annotate", "cluster", name, arg, "--overwrite").returncode == 0


def lift(ctx, ns, name):
    """The pause lifted, tried again for RESUME_S until a read of the Cluster shows none: a lift whose answer timed out may still have been applied."""
    def gone():
        set_pause(ctx, ns, name, False)
        c = cluster(ctx, ns, name)
        return bool(c) and not paused(c)
    return until(RESUME_S, gone)


def by_hand(ctx, ns, name):
    """The kubectl that lifts the pause."""
    return f"`kubectl --context {ctx} -n {ns} annotate cluster {name} {PAUSE}-`"


def left_paused(name, i, alone, lift_by_hand):
    """What a pause left on holds down, and who lifts it."""
    if alone:
        return (f" {name}'s reconciliation is still paused ({PAUSE}: disabled), so {i}, its only instance, stays down, and the board's database with it: "
                f"no delivery can start while it is down, so a person with the cluster's credentials lifts the pause by hand, {lift_by_hand}.")
    return (f" {name}'s reconciliation is still paused ({PAUSE}: disabled), so {i} stays down and failover stays off: "
            f"the next hub delivery resumes it, or {lift_by_hand} does now.")


def resume(ctx, ns, name, say):
    """Lift a pause an earlier run left on the Cluster."""
    c = cluster(ctx, ns, name)
    if c and paused(c):
        if not set_pause(ctx, ns, name, False):
            raise SystemExit(f"{name}'s reconciliation is paused ({PAUSE}: disabled), left by an earlier run, and couldn't be resumed")
        say(f"• {name}'s reconciliation was left paused by an earlier run: resumed, so it fails over again")


until = lambda seconds, test: volume_detach.until(seconds, test, POLL)


def streaming(ctx, ns, primary):
    """The instances the primary streams to, as pg_stat_replication names them."""
    out = kube(ctx, ns, "exec", primary, "-c", "postgres", "--", "psql", "-XAt", "-c",
               "select application_name from pg_stat_replication where state = 'streaming'")
    return set(out.stdout.split()) if out.returncode == 0 else set()


def diff(ctx, ns, name, data, wal, n, say):
    """The change set's lines: a grow the confirm may restart afk-pg for, and a grow an earlier run left short."""
    c = cluster(ctx, ns, name)
    if not c:
        return
    have, grows = wanted(c), []
    for role, q in (("PG_DATA", data), ("PG_WAL", wal)):
        if quantity(q) and have.get(role) and quantity(q) > have[role]:
            grows.append(f"its {ROLES[role]} disk grows from {gb(have[role])} to {gb(quantity(q))}")
    n = int(n or 1)
    if n > 1:
        stops = (f"where a claim doesn't grow attached, its {n} instances restart one at a time, replicas first, then one "
                 f"switchover of the primary, with failover paused for at most {-(-(HELD_S + RESUME_S + HELD_GRACE_S) // 60)} minutes each time")
    else:
        stops = f"where a claim doesn't grow attached, the board's database stops for at most {-(-(HELD_S + RESUME_S + BACK_S + GRACE_S) // 60)} minutes while its disk detaches"
    if grows:
        say(f"### afk-restart {ns} Cluster/{name} {name}: {', and '.join(grows)}; {stops}")
    left = short(have, claims(ctx, ns, name))
    if left:
        say(f"### afk-unfinished {ns} Cluster/{name} claims short of {name}'s size, which an earlier run left: {told(left, have)}; the run grows them, and {stops}")
    if paused(c):
        say(f"### afk-unfinished {ns} Cluster/{name} {name}'s reconciliation is paused, left by an earlier run: the run resumes it")


class Failed(Exception):
    pass


def apply(ctx, ns, name, say, force=False):
    """Every claim of the Cluster at its size, detaching an instance's disks where they won't grow attached."""
    c = cluster(ctx, ns, name)
    if not c:
        return
    want = wanted(c)
    left = short(want, claims(ctx, ns, name))
    if not left and not force:
        return
    if left:
        say(f"• {name}'s claims grow to the Cluster's size: {told(left, want)}")
        until(ONLINE_S, lambda: not short(want, claims(ctx, ns, name)))
        left = short(want, claims(ctx, ns, name))
        if not left and not force:
            say(f"✓ {name}'s claims read the Cluster's size, grown attached")
            return
    pvcs = claims(ctx, ns, name)
    names = instances(c, pvcs)
    targets = names if force else sorted({label(p, "cnpg.io/instanceName") for p in left})
    # The right comes with the cluster-base bundle (hub-bundle), which can run after this does.
    if volume_detach.attachments(ctx, []) is None:
        raise SystemExit(f"{name}'s claims didn't grow attached ({told(left, want)}), and VolumeAttachments can't be read, so nothing was stopped: "
                         "the cluster-base bundle gives the hub's deliverer that read (hub-bundle), then this delivery again")
    say(f"{name}'s claims didn't grow attached, so each instance holding one goes down alone until its disks detach: {', '.join(targets)}"
        if not force else f"AFK_PG_GROW_DETACH=always: each of {name}'s instances goes down alone until its disks detach: {', '.join(targets)}")
    now = pods(ctx, ns, name)
    primary = (c.get("status") or {}).get("currentPrimary")
    targets.sort(key=lambda i: (ready(now.get(i)), i == primary, i))
    for i in targets:
        detach(ctx, ns, name, i, want, names, say)
    left = short(want, claims(ctx, ns, name))
    if left:
        raise SystemExit(f"{name}'s claims still read short after each instance came back: {told(left, want)}")
    say(f"✓ {name}'s claims read the Cluster's size")


def switchover(ctx, ns, name, primary, names, say):
    """The primary handed to a ready replica it streams to, as `kubectl cnpg promote` does."""
    to = until(HEALTHY_S, lambda: next((i for i in names if i != primary and ready(pods(ctx, ns, name).get(i)) and i in streaming(ctx, ns, primary)), None))
    if not to:
        raise Failed(f"no replica of {name} read ready and streaming from {primary} in {HEALTHY_S} s, so the primary wasn't switched over or stopped")
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    patch = {"status": {"targetPrimary": to, "targetPrimaryTimestamp": stamp, "phase": "Switchover in progress", "phaseReason": f"Switching over to {to}"}}
    say(f"• {primary}, the primary, hands over to {to} first: the board's writes stop for seconds")
    out = kube(ctx, ns, "patch", "cluster", name, "--subresource=status", "--type", "merge", "-p", json.dumps(patch))
    if out.returncode != 0:
        raise Failed(f"the switchover to {to} was refused: {out.stderr.strip()[-300:]}")
    done = until(SWITCH_S, lambda: (lambda c: c and (c.get("status") or {}).get("currentPrimary") == to and ready(pods(ctx, ns, name).get(to)))(cluster(ctx, ns, name)))
    if not done:
        raise Failed(f"{name}'s switchover to {to} didn't finish in {SWITCH_S} s")
    say(f"✓ {to} is the primary")


def detach(ctx, ns, name, i, want, names, say):
    """One instance down until its disks detach and grow, then back."""
    at, others = (ctx, ns, name), [x for x in names if x != i]
    if others and not until(HEALTHY_S, lambda: all(ready(pods(ctx, ns, name).get(x)) for x in others)):
        raise SystemExit(f"{', '.join(x for x in others if not ready(pods(ctx, ns, name).get(x)))} of {name} isn't ready, so {i} wasn't stopped: two instances are never down at once. "
                         f"{still_short(at, want)}")
    primary = ((cluster(ctx, ns, name) or {}).get("status") or {}).get("currentPrimary")
    try:
        if i == primary and others and ready(pods(ctx, ns, name).get(i)):
            switchover(ctx, ns, name, i, names, say)
    except Failed as e:
        raise SystemExit(f"{e}. {still_short(at, want)}")
    pvs = [v for v in ((p.get("spec") or {}).get("volumeName") for p in theirs(at, i)) if v]
    say(f"• {i} stops until no VolumeAttachment holds {', '.join(pvs)}" + ("" if others else ": the board's database is down meanwhile"))
    error, stopped = None, False
    try:
        # Inside the try: a pause whose answer timed out may still have been applied, so the finally lifts it either way.
        if not set_pause(ctx, ns, name, True):
            error = f"{name}'s reconciliation couldn't be paused, so {i} wasn't stopped"
        else:
            stopped = True
            error = stop(at, i, (want, pvs), say)
    finally:
        lifted = lift(ctx, ns, name)
    if not lifted or error:
        failed(at, i, want, (error, stopped, lifted, not others))
    if not until(BACK_S, lambda: ready(pods(ctx, ns, name).get(i)) and not short(want, theirs(at, i))):
        raise SystemExit(f"{i} didn't come back ready with its claims at the size in {BACK_S} s: {reads(theirs(at, i))}. {still_short(at, want)}")
    say(f"✓ {i} is back, its claims at the size")


def theirs(at, i):
    """The instance's claims."""
    return [p for p in claims(*at) if label(p, "cnpg.io/instanceName") == i]


def reads(pvcs):
    return "; ".join(f"{oname(p)} reads {gb(capacity(p))} ({conditions(p) or 'no condition'})" for p in pvcs)


def still_short(at, want):
    return f"Claims short: {told(short(want, claims(*at)), want)}"


def stop(at, i, disks, say):
    """The paused instance's pod deleted and its disks waited on until they detach and grow: the error, or None."""
    (ctx, ns, name), (want, pvs) = at, disks
    kube(ctx, ns, "delete", "pod", i, "--wait=false")
    if not until(GONE_S, lambda: i not in pods(ctx, ns, name)):
        return f"{i}'s pod was still there {GONE_S} s after its delete"
    held = None

    def down():
        nonlocal held
        held = volume_detach.attachments(ctx, pvs)
        return held == [] and all(grown(ctx, p, want) for p in theirs(at, i))
    if not until(DETACHED_S, down):
        return f"{i}'s disks didn't detach and grow in {DETACHED_S} s: {volume_detach.said(held)}; {reads(theirs(at, i))}"
    say(f"✓ {i}'s disks are detached at the size: it starts again, and its mount grows the filesystem")
    return None


def failed(at, i, want, how):
    """The run's end where the pause is still on or the instance's disks didn't grow: what it leaves, as a SystemExit."""
    (ctx, ns, name), (error, stopped, lifted, alone) = at, how
    if not lifted:
        state = left_paused(name, i, alone, by_hand(*at)) if stopped else (
            f" {name}'s reconciliation may be paused ({PAUSE}: disabled), so failover may be off, though {i} still runs: "
            f"the next hub delivery resumes it, or {by_hand(*at)} does now.")
        what = error or f"{i}'s disks grew"
        raise SystemExit(f"{what}.{state} {still_short(at, want)}")
    until(BACK_S, lambda: ready(pods(ctx, ns, name).get(i)))
    raise SystemExit(f"{error}." + (f" {i} was started again." if stopped else "") + f" {still_short(at, want)}")


def grown(ctx, pvc, want):
    """Whether the disk under a claim has reached its role's size, whatever its filesystem reads."""
    return volume_detach.disk_grown(ctx, pvc, want.get(label(pvc, "cnpg.io/pvcRole"), 0))


if __name__ == "__main__":
    mode, ctx, ns, name = sys.argv[1:5]
    say = lambda line: print(line, flush=True)
    if mode == "resume":
        resume(ctx, ns, name, say)
    elif mode == "diff":
        diff(ctx, ns, name, *sys.argv[5:8], say)
    elif mode == "apply":
        apply(ctx, ns, name, say, force=os.environ.get("AFK_PG_GROW_DETACH") == "always")
    else:
        raise SystemExit(f"pg_grow.py resume, diff or apply, not {mode}")
