import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ChangePattern } from "../domain/delivery-chains";
import { ZOT_DISK_RUNBOOK } from "../cells/registry-disk";
import { changeText } from "./change-set";
import { keptItems, patternMatches } from "./gate";
import { changeItems, JOB_DEADLINE_S, parseInstallOutput } from "./helm";
import { KUBECTL_IN_PROCESS } from "./kubectl-in-process";

const CELL = path.join(__dirname, "../../../deploy/cell");
const NS = "afk-cell-fixture";

// A detach is a few hundred stand-in calls, and a timeout several hundred more.
const SLOW = 60_000;

// A kubectl that stands in for the cell Zot's disk on AKS (AFK-10765): claim
// zot-data, which Deployment zot (one replica, Recreate) mounts. `DISK` says
// how Azure grows the disk once the claim's request is patched, as
// hub-openbao-grow.test.ts plays OpenBao's. "attached" grows it in place, a
// few reads later. "detached" grows the disk only once no VolumeAttachment
// holds it, and the claim reaches the size when the pod mounts it again.
// "blind" grows the disk while attached, as Azure did on 24 Oct 2026, but the
// node can't see it: the claim reaches the size only where the pod was made
// again after the attachment went. "lingering" grows it as "detached" does,
// as Kubernetes 1.32 on reads it: the claim keeps Resizing beside
// FileSystemResizePending, its allocatedResourceStatuses NodeResizePending,
// after a spell of ControllerResizeInProgress. "stuck" never grows it. A
// stopped pod's attachment lingers for three reads. The Deployment makes its
// pod again while scaled to 1, ready a read later, with a new name. HANG=pv
// has every read of the PV hang until its request timeout, and SCALE=timeout
// has the scale to 0 applied though its answer times out, and back-once
// times the first scale back out before the server takes it. CLAIM_FAIL has
// one read of the claim time out: the first, or the first after the check
// that VolumeAttachments can be read, just before Zot stops.
// Every call is
// logged.
const KUBECTL = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["STAND_IN"]
state_file = os.path.join(d, "state.json")
s = json.load(open(state_file))
a = sys.argv[1:]
a = a[2:] if a[:1] == ["--context"] else a
bound = a[0].split("=")[1].rstrip("s") if a[:1] and a[0].startswith("--request-timeout=") else None
a = a[1:] if bound else a
a = a[2:] if a[:1] == ["-n"] else a
open(os.path.join(d, "calls.log"), "a").write(" ".join(a) + "\n")
disk = os.environ["DISK"]
c, pod = s["claim"], s["pod"]
out, err, code = "", "", 0

def disks():
    if c["request"] == c["capacity"]:
        return
    if disk == "attached":
        c["reads"] = c.get("reads", 0) + 1
        if c["reads"] > 2:
            c["pvsize"] = c["capacity"] = c["request"]
    elif disk == "blind":
        c["pvsize"] = c["request"]
        c["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
    elif disk == "lingering":
        if c["pv"] not in s["va"]:
            c["detachedReads"] = c.get("detachedReads", 0) + 1
            if c["detachedReads"] <= 2:
                c["allocated"] = "ControllerResizeInProgress"
            else:
                c["pvsize"], c["allocated"] = c["request"], "NodeResizePending"
            c["conditions"] = [{"type": "Resizing"}, {"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
        else:
            c["conditions"] = [{"type": "Resizing"}]
    elif disk == "detached":
        if c["pv"] not in s["va"]:
            c["pvsize"] = c["request"]
            c["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
        else:
            c["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]
    else:
        c["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]

def deployment():
    if s["replicas"] == 0 and pod["up"]:
        pod.update(up=False, ready=False)
    elif s["replicas"] == 1 and not pod["up"]:
        pod.update(up=True, ready=False, n=pod["n"] + 1)
        c["remadeDetached"] = c["pv"] not in s["va"]
        s["va"][c["pv"]] = 3
    elif pod["up"] and not pod["ready"] and not s.get("sick"):
        pod["ready"] = True
        if c["pvsize"] == c["request"] and (disk != "blind" or c.get("remadeDetached")):
            c["capacity"], c["conditions"] = c["pvsize"], []
            c.pop("allocated", None)

timed_out = (1, "", "Unable to connect to the server: context deadline exceeded")
claim_fail = os.environ.get("CLAIM_FAIL")
if a[:2] == ["get", "volumeattachments"]:
    s["vaReads"] = s.get("vaReads", 0) + 1
if a[:2] == ["get", "pvc"] and claim_fail and not s.get("claimFailed") and (claim_fail == "first" or s.get("vaReads")):
    s["claimFailed"] = True
    code, out, err = timed_out
elif a[:2] == ["get", "pvc"]:
    disks()
    if s.get("noClaim"):
        code, err = 1, 'Error from server (NotFound): persistentvolumeclaims "zot-data" not found'
    else:
        out = json.dumps({"metadata": {"name": "zot-data"}, "spec": {"volumeName": c["pv"], "resources": {"requests": {"storage": c["request"]}}},
                          "status": {"capacity": {"storage": c["capacity"]}, "conditions": c.get("conditions", []),
                                     **({"allocatedResourceStatuses": {"storage": c["allocated"]}} if c.get("allocated") else {})}})
elif a[:2] == ["get", "pod"]:
    deployment()
    items = [{"metadata": {"name": f"zot-6bdc7dd878-{pod['n']}"}, "status": {"conditions": [{"type": "Ready", "status": "True" if pod["ready"] else "False"}]}}] if pod["up"] else []
    out = json.dumps({"items": items})
elif a[:2] == ["get", "pv"] and os.environ.get("HANG") == "pv":
    # An API server that never answers: a call with a request timeout gives up at it, and the test's clock moves by as much; one without hangs.
    if not bound:
        import time
        time.sleep(3600)
    open(os.path.join(d, "hung"), "w").write(bound)
    code, err = 1, "Unable to connect to the server: context deadline exceeded"
elif a[:2] == ["get", "pv"]:
    disks()
    out = c["pvsize"]
elif a[:2] == ["get", "volumeattachments"]:
    if os.environ.get("VA") == "refused":
        code, err = 1, "volumeattachments.storage.k8s.io is forbidden"
    else:
        for pv in list(s["va"]):
            if not pod["up"]:
                s["va"][pv] -= 1
                if s["va"][pv] <= 0:
                    del s["va"][pv]
        out = json.dumps({"items": [{"spec": {"nodeName": "aks-system-0", "source": {"persistentVolumeName": pv}}} for pv in sorted(s["va"])]
                          + [{"spec": {"nodeName": "aks-system-1", "source": {"persistentVolumeName": "pv-other"}}}]})
elif a[0] == "patch":
    c["request"] = json.loads(a[a.index("-p") + 1])["spec"]["resources"]["requests"]["storage"]
    s["events"].append("patch " + c["request"])
elif a[0] == "scale" and os.environ.get("SCALE") == "back-once" and a[2].endswith("=1") and not s.get("backFailed"):
    # The scale back's answer timed out before the server took it.
    s["backFailed"] = True
    s["events"].append("scale 1 timed out")
    code, out, err = timed_out
elif a[0] == "scale":
    s["replicas"] = int(a[2].split("=")[1])
    s["events"].append(f"scale {s['replicas']}")
    deployment()
    # The scale applied, and its answer timed out.
    if os.environ.get("SCALE") == "timeout" and s["replicas"] == 0:
        code, err = 1, "Unable to connect to the server: context deadline exceeded"
json.dump(s, open(state_file, "w"))
print(out, end="")
sys.stderr.write(err)
sys.exit(code)
`;

interface Opts {
  /** The claim's request and capacity, where they aren't 64Gi. */
  request?: string;
  capacity?: string;
  noClaim?: boolean;
  /** Zot's pod never reads ready again once made. */
  sick?: boolean;
  env?: Record<string, string>;
  /** Runs the stand-in as a process on PATH, a process a call, rather than inside the script. */
  onPath?: boolean;
}

const run = (disk: "attached" | "detached" | "blind" | "lingering" | "stuck", call: string, o: Opts = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-zot-grow-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  const request = o.request ?? "64Gi";
  const state = {
    claim: { request, capacity: o.capacity ?? request, pvsize: o.capacity ?? request, pv: "pv-zot", conditions: [] as unknown[] },
    pod: { up: true, ready: true, n: 1 },
    replicas: 1,
    va: { "pv-zot": 3 } as Record<string, number>,
    events: [] as string[],
    noClaim: !!o.noClaim,
    sick: !!o.sick,
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  // Its polls don't sleep: a sleep moves a clock of the test's own, which bounds each wait, and each poll's
  // stand-in runs in the script's process unless onPath asks.
  const script = [
    ...(o.onPath ? [] : [KUBECTL_IN_PROCESS]),
    "import os, sys",
    `sys.path.insert(0, ${JSON.stringify(CELL)})`,
    "sys.dont_write_bytecode = True",
    "import cell_zot_grow",
    "clock = [0.0]",
    "import volume_detach",
    // A loaded machine's stand-in is never killed as a hung kubectl would be.
    "volume_detach.CALL_S = 300",
    // A clock of volume_detach's own: patching the time module would move it inside subprocess's own waits too.
    "import types",
    "volume_detach.time = types.SimpleNamespace(sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])",
    // A call the stand-in hung moves the clock by its request timeout.
    "_run = volume_detach.subprocess.run",
    "def _timed(*a, **k):",
    "    got, hung = _run(*a, **k), os.path.join(os.environ['STAND_IN'], 'hung')",
    "    if os.path.exists(hung):",
    "        clock[0] += float(open(hung).read()); os.remove(hung)",
    "    return got",
    "volume_detach.subprocess.run = _timed",
    call,
  ].join("\n");
  const r = spawnSync("python3", ["-I", "-c", script], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN: dir, DISK: disk, ...o.env },
    encoding: "utf8",
    timeout: 30_000,
  });
  const log = path.join(dir, "calls.log");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...r, calls, state: JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) as typeof state };
};

const GIB = 2 ** 30;
const apply = (disk: Parameters<typeof run>[0], o: Opts & { want?: string; force?: boolean } = {}) =>
  run(disk, `cell_zot_grow.apply("fixture-cell", "${NS}", ${(Number.parseInt(o.want ?? "128Gi") * GIB).toString()}, "${o.want ?? "128Gi"}", print, force=${o.force ? "True" : "False"})`, o);

// The minutes in what a script's change set shows, and in a runbook that quotes them.
const minutesIn = (text: string) => [...text.matchAll(/at most (\d+) minutes/g)].map((m) => Number(m[1]));

describe("the cell Zot's disk grown by a fence delivery (AFK-10765)", () => {
  // The one case whose kubectl is the stand-in on PATH, a process a call, as the script meets a real one.
  it("patches the claim and waits for it alone where the disk grows attached, and stops nothing", () => {
    const r = apply("attached", { onPath: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 128Gi"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true, n: 1 });
    expect(r.stdout).toContain("✓ zot-data reads 128.0 GB, grown attached");
  });

  it("stops Zot until no VolumeAttachment holds the disk and the disk reads its size where it grows only detached, then brings it back ready at the size", () => {
    const r = apply("detached");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("128Gi");
    expect(r.state.pod).toMatchObject({ up: true, ready: true, n: 2 });
    expect(r.stdout).toContain("the cell's pushes and pulls wait meanwhile");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ Zot is back, and zot-data reads 128.0 GB");
    // Its namespace is the cell's, on every call.
    expect(r.calls.filter((c) => c.startsWith("scale"))).toEqual(["scale deployment/zot --replicas=0", "scale deployment/zot --replicas=1"]);
  }, SLOW);

  it("starts Zot again only once no VolumeAttachment holds the disk, where it grew attached but the node couldn't see it", () => {
    const r = apply("blind");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.claim.capacity).toBe("128Gi");
    const down = r.calls.indexOf("scale deployment/zot --replicas=0");
    const up = r.calls.indexOf("scale deployment/zot --replicas=1");
    expect(r.calls.slice(down, up).filter((c) => c === "get volumeattachments -o json").length).toBeGreaterThanOrEqual(3);
  }, SLOW);

  it("waits while the controller is still at it, and reads a disk grown detached as grown, though its claim keeps Resizing beside FileSystemResizePending", () => {
    const r = apply("lingering");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("128Gi");
  }, SLOW);

  it("gives up where the disk never grows, bringing Zot back and saying what the claim and the attachment read", () => {
    const r = apply("stuck");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(
      "zot-data's disk didn't detach and grow in 300 s: no VolumeAttachment held it; zot-data reads 64.0 GB of 128.0 GB (Resizing: disk must be detached to be resized). Zot was started again.",
    );
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true });
  }, SLOW);

  it("brings Zot back within worst() where every read of the PV hangs, each bounded by its request timeout (AFK-9945)", () => {
    const want = 128 * GIB;
    const r = run(
      "detached",
      [
        "try:",
        `    cell_zot_grow.apply("fixture-cell", "${NS}", ${want.toString()}, "128Gi", print)`,
        "finally:",
        "    print('took', clock[0], 'of', cell_zot_grow.worst())",
      ].join("\n"),
      { env: { HANG: "pv" } },
    );
    expect(r.signal, "a PV read hung unbounded, and the script was killed with Zot at 0").toBeNull();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data's disk didn't detach and grow in 300 s: no VolumeAttachment held it");
    expect(r.calls.some((c) => c.startsWith("get pv pv-zot"))).toBe(true);
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true });
    const [took, worst] = r.stdout.match(/took (\S+) of (\S+)/)!.slice(1).map(Number);
    expect(took).toBeLessThanOrEqual(worst);
  }, SLOW);

  it("brings Zot back where the scale to 0 was applied though its answer timed out (AFK-9945)", () => {
    const r = apply("detached", { env: { SCALE: "timeout" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Deployment zot couldn't be scaled to 0, so its disk wasn't grown");
    expect(r.stderr).toContain("Zot was started again.");
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true });
  }, SLOW);

  it("tries the scale back again where its answer timed out, so Zot comes back (AFK-9945)", () => {
    const r = apply("detached", { env: { SCALE: "back-once" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1 timed out", "scale 1"]);
    expect(r.state.pod).toMatchObject({ up: true, ready: true });
  }, SLOW);

  it("reads the disk's PV from each poll's claim, so a claim read that timed out as Zot stops doesn't hold it at 0 (AFK-9945)", () => {
    const r = apply("detached", { env: { CLAIM_FAIL: "after-check" } });
    expect(r.status, r.stderr).toBe(0);
    expect((r.state as Record<string, unknown>).claimFailed).toBe(true);
    expect(r.state.claim.capacity).toBe("128Gi");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ Zot is back, and zot-data reads 128.0 GB");
  }, SLOW);

  it("changes nothing, and says so, where the claim can't be read, rather than reading it as not made yet (AFK-9945)", () => {
    const r = apply("detached", { env: { CLAIM_FAIL: "first" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("zot-data couldn't be read, so nothing was changed");
    expect(r.state.events).toEqual([]);
  });

  it("fails, naming the claim, where Zot doesn't come back ready", () => {
    const r = apply("detached", { sick: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Zot didn't come back ready with its claim at the size in 300 s: zot-data reads 64.0 GB of 128.0 GB");
    expect(r.state.replicas).toBe(1);
  }, SLOW);

  it("stops nothing where it can't read VolumeAttachments", () => {
    const r = apply("detached", { env: { VA: "refused" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("VolumeAttachments can't be read, so Zot wasn't stopped");
    expect(r.state.events).toEqual(["patch 128Gi"]);
  }, SLOW);

  it("refuses a size below the claim's before anything changes", () => {
    const r = apply("attached", { request: "256Gi" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("The cell Zot's disk is 256.0 GB (zot-data), and the cell's values give 128.0 GB: a claim never shrinks, so nothing was changed");
    expect(r.state.events).toEqual([]);
    expect(run("attached", `cell_zot_grow.check("fixture-cell", "${NS}", 128 * 2**30)`, { request: "256Gi" }).status).not.toBe(0);
    expect(run("attached", `cell_zot_grow.check("fixture-cell", "${NS}", 128 * 2**30)`, { request: "128Gi" }).status).toBe(0);
  });

  it("finishes a grow an earlier run left short, and does nothing where the claim is at the size", () => {
    const r = apply("detached", { request: "128Gi", capacity: "64Gi" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["scale 0", "scale 1"]);
    expect(r.state.claim.capacity).toBe("128Gi");
    const held = apply("detached", { request: "128Gi" });
    expect(held.status, held.stderr).toBe(0);
    expect(held.state.events).toEqual([]);
  }, SLOW);

  it("detaches where AFK_CELL_ZOT_GROW_DETACH=always asks, though the disk grew attached, for a proof", () => {
    const r = apply("attached", { force: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["patch 128Gi", "scale 0", "scale 1"]);
    expect(r.state.pod.n).toBe(2);
  }, SLOW);

  it("does nothing before the chart has made the claim", () => {
    const r = apply("attached", { noClaim: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["get pvc zot-data -o json"]);
  });

  it("gives the ops manager's runbook for a cell's Zot disk the minutes its change set shows (AFK-9945)", () => {
    const r = spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(CELL)}); sys.dont_write_bytecode = True; import cell_zot_grow; print(cell_zot_grow.STOPS)`], { cwd: tmpdir(), encoding: "utf8" });
    expect(minutesIn(r.stdout)).toHaveLength(1);
    expect(minutesIn(ZOT_DISK_RUNBOOK)).toEqual(minutesIn(r.stdout));
  });

  it("fits every wait at its bound inside the delivery Job's deadline with 20 minutes for the install's other steps", () => {
    const r = spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(CELL)}); sys.dont_write_bytecode = True; import cell_zot_grow; print(cell_zot_grow.worst())`], { cwd: tmpdir(), encoding: "utf8" });
    expect(Number(r.stdout.trim()) + 20 * 60).toBeLessThanOrEqual(JOB_DEADLINE_S);
  });

  it("reads the size the chart renders for zot-data alone", () => {
    const rendered = (text: string) => spawnSync("python3", ["-I", path.join(CELL, "cell_zot_grow.py"), "rendered"], { cwd: tmpdir(), input: text, encoding: "utf8" }).stdout.trim();
    const chart = [
      "---\n# Source: afk-cell/templates/buildkit.yaml\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: buildkit-state\nspec:\n  resources:\n    requests:\n      storage: 50Gi",
      "---\n# Source: afk-cell/templates/zot.yaml\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: zot-data\n  annotations:\n    helm.sh/resource-policy: keep\nspec:\n  accessModes: [ReadWriteOnce]\n  storageClassName: managed-csi\n  resources:\n    requests:\n      storage: 128Gi",
      "---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: zot",
    ].join("\n");
    expect(rendered(chart)).toBe("128Gi");
    expect(rendered(chart.replace("name: zot-data", "name: other"))).toBe("");
  });
});

describe("a fence delivery's change set for the cell Zot's disk (AFK-10765)", () => {
  const diff = (o: Opts = {}) => run("attached", `cell_zot_grow.diff("fixture-cell", "${NS}", 128 * 2**30, print)`, o);
  const nothingRead = (() => {
    throw new Error("no block, so nothing reads the cluster");
  }) as never;
  // The patterns a cell's fence step keeps for the user (chain.ts's own example): a cell's base.
  const FENCE: ChangePattern[] = [{ kind: "Service", line: "LoadBalancer" }, { kind: "PersistentVolumeClaim" }, { key: "pool.*" }];

  it("shows a grow as a line of the claim's own kind, which the changes gate on a fence step keeps for the user, with Zot's restart beside it", async () => {
    const r = diff();
    expect(r.stdout.trim().split("\n")).toEqual([
      `### afk-grow ${NS} PersistentVolumeClaim/zot-data zot-data grows from 64.0 GB to 128.0 GB; the cell Zot's disk grows before the cell's release, which then finds it at the size`,
      `### afk-restart ${NS} Deployment/zot the cell's Zot: its disk grows from 64.0 GB to 128.0 GB; where it doesn't grow attached, Zot stops for at most 15 minutes while its disk detaches; pushes and pulls through the cell's Zot wait meanwhile, and so do session, environment and check starts whose images aren't on their node`,
    ]);
    const read = parseInstallOutput(r.stdout);
    expect(read.grows).toEqual([
      { namespace: NS, what: "PersistentVolumeClaim/zot-data", detail: "zot-data grows from 64.0 GB to 128.0 GB", why: "the cell Zot's disk grows before the cell's release, which then finds it at the size" },
    ]);
    const items = await changeItems(read, nothingRead, nothingRead);
    expect(items).toHaveLength(2);
    expect(changeText(items)).toMatch(/^\[workload\] PersistentVolumeClaim\/zot-data in afk-cell-fixture: running → grows \(the cell Zot's disk grows/);
    // The gate's own match: so even afk's promotion waits for the user's Accept.
    expect(patternMatches({ kind: "PersistentVolumeClaim" }, items[0])).toBe(true);
    expect(keptItems(FENCE, items).map((k) => k.item.what)).toEqual(["PersistentVolumeClaim/zot-data"]);
  });

  it("shows a grow an earlier run left short as unfinished, which the gate keeps too", async () => {
    const r = diff({ request: "128Gi", capacity: "64Gi" });
    expect(r.stdout.trim().split("\n")).toEqual([
      `### afk-unfinished ${NS} PersistentVolumeClaim/zot-data zot-data reads 64.0 GB of 128.0 GB, which an earlier run left short: the run grows it, and where it doesn't grow attached, Zot stops for at most 15 minutes while its disk detaches; pushes and pulls through the cell's Zot wait meanwhile, and so do session, environment and check starts whose images aren't on their node`,
    ]);
    const items = await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead);
    expect(changeText(items)).toMatch(/^\[workload\] PersistentVolumeClaim\/zot-data in afk-cell-fixture: running → finishes \(zot-data reads 64\.0 GB of 128\.0 GB/);
    expect(keptItems(FENCE, items)).toHaveLength(1);
  });

  it("says nothing where the sizes hold, so an unchanged cell reads empty, and nothing before the claim is made", async () => {
    const r = diff({ request: "128Gi" });
    expect(r.stdout).toBe("");
    expect(await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead)).toEqual([]);
    expect(diff({ noClaim: true }).stdout).toBe("");
  });
});
