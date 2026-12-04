import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { KUBECTL_IN_PROCESS } from "./kubectl-in-process";

const HUB = path.join(__dirname, "../../../deploy/hub");

// A detached grow's 15-minute waits are hundreds of stand-in calls, which run
// inside the script but for one case's, and the hung rollout's watch (AFK-10149).
const SLOW = 60_000;

// A kubectl that stands in for the hub's zot-data on AKS (AFK-2491): `disk` says
// how Azure grows it. "attached" grows it in place. "detached" grows the disk only
// once Zot is stopped, and then leaves the claim at FileSystemResizePending, its
// capacity unchanged, until a pod mounts it again. While attached it already shows
// FileSystemResizePending beside the old size, as the hub did on 24 Oct. "blind"
// grows the disk while attached, as Azure did on 24 Oct, but the node can't see
// it: the PV reads the new size at once, and the filesystem grows only where Zot
// starts again after its VolumeAttachment has gone (AFK-9571). "lingering"
// grows it detached as Kubernetes 1.32 on reads it (AFK-9854): the claim keeps
// `Resizing` beside FileSystemResizePending, its allocatedResourceStatuses
// NodeResizePending, until a pod mounts it. "controller" has the PV read the
// size while the claim says ControllerResizeInProgress. "stuck" never
// grows it. Zot's VolumeAttachment lingers for three reads after Zot stops.
// Every call is logged, one line each. HANG=pv has every read of the PV hang
// until its request timeout, and HANG=rollout the rollout's watch for good.
// SCALE=zero-timeout has the scale to 0 applied though its answer times out,
// and back-once times the first scale back out before the server takes it,
// back-never every one.
// CLAIM=fail-after-stop times out the first read of the claim with Zot at 0.
const KUBECTL = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["STAND_IN"]
state_file, log = os.path.join(d, "state.json"), os.path.join(d, "calls.log")
s = json.load(open(state_file))
a = sys.argv[1:]
a = a[2:] if a[:1] == ["--context"] else a
bound = a[0].split("=")[1].rstrip("s") if a[:1] and a[0].startswith("--request-timeout=") else None
a = a[1:] if bound else a
a = a[2:] if a[:1] == ["-n"] else a
open(log, "a").write(" ".join(a) + "\n")
disk = os.environ["DISK"]
out = ""
hang, scale_fault = os.environ.get("HANG"), os.environ.get("SCALE")
def timed_out():
    json.dump(s, open(state_file, "w"))
    sys.stderr.write("Unable to connect to the server: context deadline exceeded\n")
    sys.exit(1)
def hung():
    # An API server that never answers: a call with a request timeout gives up at it, and the test's clock moves by as much; one without hangs.
    if not bound:
        import time
        time.sleep(3600)
    open(os.path.join(d, "hung"), "w").write(bound)
    timed_out()
if hang == "pv" and a[:2] == ["get", "pv"]:
    hung()
if hang == "rollout" and a[0] == "rollout":
    import time
    time.sleep(3600)
if os.environ.get("CLAIM") == "fail-after-stop" and a[:3] == ["get", "pvc", "zot-data"] and a[-1] == "json" and not s["replicas"] and not s.get("claimFailed"):
    s["claimFailed"] = True
    timed_out()
if scale_fault == "back-never" and a[0] == "scale" and a[2].endswith("=1"):
    timed_out()
if scale_fault == "back-once" and a[0] == "scale" and a[2].endswith("=1") and not s.get("backFailed"):
    s["backFailed"] = True
    timed_out()
if a[0] == "patch":
    s["requested"] = json.loads(a[a.index("-p") + 1])["spec"]["resources"]["requests"]["storage"]
    if disk == "attached":
        s["pv"] = s["capacity"] = s["requested"]
    elif disk == "blind":
        s["pv"] = s["requested"]
        s["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
    elif disk == "detached":
        s["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
    elif disk == "controller":
        s["pv"], s["allocated"] = s["requested"], "ControllerResizeInProgress"
        s["conditions"] = [{"type": "Resizing"}]
    else:
        s["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]
elif a[0] == "scale":
    s["replicas"] = int(a[2].split("=")[1])
    if s["replicas"]:
        s["startedDetached"] = not s["attached"]
        s["attached"] = True
    else:
        s["vaLeft"] = 3
        if scale_fault == "zero-timeout":
            timed_out()
elif a[0] == "rollout":
    if s["replicas"] and s["pv"] == s["requested"] and (disk != "blind" or s.get("startedDetached")) and disk != "controller":
        s["capacity"], s["conditions"] = s["pv"], []
        s.pop("allocated", None)
elif a[:2] == ["get", "volumeattachments"] and os.environ.get("VA") == "refused":
    sys.stderr.write("volumeattachments.storage.k8s.io is forbidden\n")
    sys.exit(1)
elif a[:2] == ["get", "volumeattachments"]:
    if not s["replicas"] and s["attached"]:
        s["vaLeft"] -= 1
        s["attached"] = s["vaLeft"] > 0
    items = [{"spec": {"nodeName": "aks-system-0", "source": {"persistentVolumeName": "pvc-zot"}}}] if s["attached"] else []
    out = json.dumps({"items": items + [{"spec": {"nodeName": "aks-system-1", "source": {"persistentVolumeName": "pvc-other"}}}]})
elif a[:3] == ["get", "pvc", "zot-data"] and a[-1] == "json":
    if disk == "lingering" and not s["replicas"] and not s["attached"]:
        s["pv"], s["allocated"] = s["requested"], "NodeResizePending"
        s["conditions"] = [{"type": "Resizing"}, {"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
    elif disk == "lingering":
        s["conditions"] = [{"type": "Resizing"}]
    if disk == "detached" and not s["replicas"]:
        s["detachedPolls"] = s.get("detachedPolls", 0) + 1
        if s["detachedPolls"] <= 2:
            s["conditions"] = [{"type": "Resizing"}]
        else:
            s["pv"] = s["requested"]
            s["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
    status = {"capacity": {"storage": s["capacity"]}, "conditions": s["conditions"]}
    if s.get("allocated"):
        status["allocatedResourceStatuses"] = {"storage": s["allocated"]}
    out = json.dumps({"spec": {"volumeName": "pvc-zot"}, "status": status})
elif a[:3] == ["get", "pvc", "zot-data"] and os.environ.get("CAPACITY") == "timeout":
    sys.stderr.write("Unable to connect to the server: context deadline exceeded\n")
    sys.exit(1)
elif a[:3] == ["get", "pvc", "zot-data"]:
    out = s["capacity"]
elif a[:3] == ["get", "pv", "pvc-zot"]:
    out = s["pv"]
json.dump(s, open(state_file, "w"))
print(out, end="")
`;

// A case that walks a whole 15-minute wait polls every 30 s of the test's clock rather than the script's 5 s:
// the bounds are the clock's, so they hold, and the walk is 30 polls of the stand-in rather than 180.
const WALK = ["zot_grow.POLL = 30"];

// The rollout's watch alone runs the stand-in as a process, so a watch that never answers is killed at its
// bound, which is real time; every other call runs in the script's process.
const ROLLOUT_ON_PATH = [
  "_in_process = zot_grow.subprocess.run",
  "zot_grow.subprocess.run = lambda cmd, *a, **k: (_real_run if cmd[:1] == ['kubectl'] and 'rollout' in cmd else _in_process)(cmd, *a, **k)",
];

const grow = (disk: "attached" | "detached" | "blind" | "lingering" | "controller" | "stuck", env: Record<string, string> = {}, onPath = false, pre: string[] = []) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-zot-grow-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  writeFileSync(path.join(dir, "state.json"), JSON.stringify({ capacity: "30Gi", pv: "30Gi", requested: "30Gi", replicas: 1, conditions: [], attached: true }));
  // Its polls don't sleep: a sleep moves a clock of the test's own, which bounds each wait, and a 15-minute wait is 180 polls of the stand-in, run in its process unless onPath asks.
  const script = [
    ...(onPath ? [] : [KUBECTL_IN_PROCESS]),
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(HUB)})`,
    "sys.dont_write_bytecode = True",
    "import zot_grow",
    "clock = [0.0]",
    // A clock of volume_detach's own: patching the time module would move it inside subprocess's own waits too.
    "import types",
    "zot_grow.volume_detach.time = types.SimpleNamespace(sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])",
    // A loaded machine's stand-in is never killed as a hung kubectl would be.
    "zot_grow.volume_detach.CALL_S = 300",
    // A call the stand-in hung moves the clock by its request timeout.
    "import os",
    "_run = zot_grow.subprocess.run",
    "def _timed(*a, **k):",
    "    got, hung = _run(*a, **k), os.path.join(os.environ['STAND_IN'], 'hung')",
    "    if os.path.exists(hung):",
    "        clock[0] += float(open(hung).read()); os.remove(hung)",
    "    return got",
    "zot_grow.subprocess.run = _timed",
    ...pre,
    "try:",
    '    zot_grow.grow("hub", zot_grow.quantity("64Gi"), "64Gi", print)',
    "finally:",
    "    sys.stderr.write(f'took {clock[0]}\\n')",
  ].join("\n");
  const run = spawnSync("python3", ["-I", "-c", script], {
    cwd: tmpdir(),
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN: dir, DISK: disk, ...env },
    encoding: "utf8",
    timeout: 50_000,
  });
  const calls = readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n");
  return { ...run, calls, state: JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) };
};

describe("the hub's zot-data grown before a release is copied (AFK-1817, AFK-2491)", () => {
  // The one case whose kubectl is the stand-in on PATH, a process a call, as the script meets a real one.
  it("waits for capacity alone where the disk grows attached, and never stops Zot", () => {
    const r = grow("attached", {}, true);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("✓ zot-data reads 64.0 GB");
    expect(r.calls.some((c) => c.startsWith("scale"))).toBe(false);
  });

  it("starts Zot again once the disk has grown detached, so its mount finishes the filesystem's resize", () => {
    const r = grow("detached");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({ capacity: "64Gi", replicas: 1, conditions: [] });
    const stop = r.calls.indexOf("scale deploy/zot --replicas=0");
    const start = r.calls.indexOf("scale deploy/zot --replicas=1");
    expect(stop).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(stop);
    // FileSystemResizePending while attached said nothing: Zot stopped all the same.
    // Detached, it starts again only after the PV reads the size, read at each poll until the attachment goes (AFK-9571).
    expect(r.calls.slice(stop, start).filter((c) => c === "get pv pvc-zot -o jsonpath={.spec.capacity.storage}")).toHaveLength(3);
    expect(r.calls.slice(start)).toContain("rollout status deploy/zot --timeout=300s");
    expect(r.stdout).toContain("✓ zot-data's disk is 64.0 GB");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ zot-data reads 64.0 GB");
  }, SLOW);

  it("starts Zot again only once no VolumeAttachment holds a disk that grew attached where the node couldn't see it (AFK-9571)", () => {
    const r = grow("blind");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({ capacity: "64Gi", replicas: 1, conditions: [], startedDetached: true });
    const stop = r.calls.indexOf("scale deploy/zot --replicas=0");
    const start = r.calls.indexOf("scale deploy/zot --replicas=1");
    // The PV read the size from the first poll, so only the attachment held Zot down: three reads of it.
    expect(r.calls.slice(stop, start).filter((c) => c === "get volumeattachments -o json")).toHaveLength(3);
    expect(r.stdout).toContain("✓ zot-data's disk is 64.0 GB and detached");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ zot-data reads 64.0 GB");
  }, SLOW);

  it("starts Zot again once the PV reads the size detached, though the claim keeps Resizing beside FileSystemResizePending (AFK-9854)", () => {
    const r = grow("lingering");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({ capacity: "64Gi", replicas: 1, conditions: [] });
    expect(r.stdout).toContain("✓ zot-data's disk is 64.0 GB and detached");
  }, SLOW);

  it("waits while the claim says the controller is still growing the volume, though the PV reads the size (AFK-9854)", () => {
    const r = grow("controller");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data's disk didn't reach 64.0 GB detached in 15 minutes");
    expect(r.state.replicas).toBe(1);
  }, SLOW);

  it("stops nothing where it can't read VolumeAttachments, saying the cluster-base bundle gives that read (AFK-9571)", () => {
    const r = grow("blind", { VA: "refused" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("VolumeAttachments can't be read, so Zot wasn't stopped and nothing was copied");
    expect(r.calls.some((c) => c.startsWith("scale"))).toBe(false);
    expect(r.state.replicas).toBe(1);
  }, SLOW);

  it("grows nothing and copies nothing where zot-data's size can't be read, rather than reading it as no claim (AFK-9945)", () => {
    const r = grow("detached", { CAPACITY: "timeout" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data's size couldn't be read, so nothing was grown or copied");
    expect(r.calls.some((c) => c.startsWith("patch") || c.startsWith("scale"))).toBe(false);
  });

  it("brings Zot back where every read of the PV hangs, each bounded by its request timeout, within the waits' bounds (AFK-9945)", () => {
    const r = grow("detached", { HANG: "pv" }, false, WALK);
    expect(r.signal, "a PV read hung unbounded, and the script was killed with Zot at 0").toBeNull();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data's disk didn't reach 64.0 GB detached in 15 minutes: nothing was copied");
    expect(r.state.replicas).toBe(1);
    // The attached wait, the detached wait, the scale back's and a poll's calls past the last.
    expect(Number(r.stderr.match(/took (\S+)/)![1])).toBeLessThanOrEqual(300 + 900 + 60 + 60);
  }, SLOW);

  it("fails, saying Zot's state is unknown, where the rollout after the scale back never answers (AFK-9945)", () => {
    const r = grow("detached", { HANG: "rollout" }, false, ["zot_grow.WATCH_S = 0.25", "zot_grow.volume_detach.REQUEST_S = 0.25", ...ROLLOUT_ON_PATH]);
    expect(r.signal, "the rollout's watch hung unbounded").toBeNull();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Zot was scaled back to 1, but its rollout wasn't read ready in 0.25 s, so whether it is up is unknown: nothing was copied");
    expect(r.state.replicas).toBe(1);
  }, SLOW);

  it("scales Zot back where the scale to 0 was applied though its answer timed out (AFK-9945)", () => {
    const r = grow("detached", { SCALE: "zero-timeout" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Deployment zot couldn't be scaled to 0, so zot-data's disk wasn't grown and nothing was copied");
    expect(r.state.replicas).toBe(1);
    expect(r.calls.some((c) => c.startsWith("get pv "))).toBe(false);
  }, SLOW);

  it("says what stopped the grow beside a scale back that never answers (AFK-9945)", () => {
    const r = grow("stuck", { SCALE: "back-never" }, false, WALK);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(
      "Deployment zot couldn't be scaled back to 1: the hub's Zot is down until it is, and nothing was copied. zot-data's disk didn't reach 64.0 GB detached in 15 minutes",
    );
  }, SLOW);

    it("tries the scale back again where its answer timed out, so Zot comes back (AFK-9945)", () => {
    const r = grow("detached", { SCALE: "back-once" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.filter((c) => c === "scale deploy/zot --replicas=1")).toHaveLength(2);
    expect(r.state).toMatchObject({ capacity: "64Gi", replicas: 1 });
  }, SLOW);

  it("reads the disk's PV from each poll's claim, so a claim read that timed out as Zot stopped doesn't hold it at 0 (AFK-9945)", () => {
    const r = grow("detached", { CLAIM: "fail-after-stop" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({ capacity: "64Gi", replicas: 1, claimFailed: true });
  }, SLOW);

  it("gives up after 15 minutes where the disk never grows, saying what the claim and the attachment say, and starts Zot again", () => {
    const r = grow("stuck", {}, false, WALK);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data's disk didn't reach 64.0 GB detached in 15 minutes: nothing was copied");
    expect(r.stderr).toContain("Resizing: disk must be detached to be resized; no VolumeAttachment held it");
    expect(r.calls.at(-2)).toBe("scale deploy/zot --replicas=1");
    expect(r.state.replicas).toBe(1);
  }, SLOW);
});
