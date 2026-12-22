import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { dataStoreRestarts } from "./gate";
import { changeText } from "./change-set";
import { changeItems, JOB_DEADLINE_S, parseInstallOutput } from "./helm";
import { KUBECTL_IN_PROCESS } from "./kubectl-in-process";
import { RUNBOOK } from "../hub-pg-disk";
import { hubTree } from "./cluster-base-tree.fixture";

const HUB = path.join(__dirname, "../../../deploy/hub");

// A whole detach is a few hundred stand-in calls, and a timeout several hundred more, in the script's process
// but for one case's (AFK-10149).
const SLOW = 60_000;

// A kubectl that stands in for afk-pg under CloudNativePG on AKS (AFK-9571).
// The Cluster's size has grown to 128Gi and the operator has patched each
// claim's request; `DISK` says how Azure grows a disk. "attached" grows it in
// place, a few reads later. "detached" grows the disk only once no
// VolumeAttachment holds it, and the claim reaches the size when a pod mounts it
// again. "blind" grows the disk while attached, as Azure did on 24 Oct 2026, but
// the node can't see it: the claim reaches the size only where its pod was made
// again after the attachment went. "lingering" grows it as "detached" does, as
// Kubernetes 1.32 on reads it (AFK-9854): the claim keeps Resizing beside
// FileSystemResizePending, its allocatedResourceStatuses NodeResizePending.
// "controller" has the PV read the size detached while the claim says
// ControllerResizeInProgress. "stuck" never grows it. A deleted pod's
// attachment lingers for three reads. While reconciliation runs, the operator
// makes a missing instance's pod again at once; while paused, never. The state
// keeps the most instances ever down at once. Every call is logged, one a line.
const KUBECTL = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["STAND_IN"]
state_file = os.path.join(d, "state.json")
s = json.load(open(state_file))
a = sys.argv[1:]
a = a[2:] if a[:1] == ["--context"] else a
a = a[1:] if a[:1] and a[0].startswith("--request-timeout=") else a
a = a[2:] if a[:1] == ["-n"] else a
open(os.path.join(d, "calls.log"), "a").write(" ".join(a) + "\n")
disk = os.environ["DISK"]
c = s["cluster"]
want = {"PG_DATA": "128Gi", "PG_WAL": "16Gi"}
out, code = "", 0

def make(i):
    p = s["pods"][i]
    p.update(up=True, ready=False, full=False, made=p.get("made", 0) + 1)
    for v in s["pvcs"].values():
        if v["instance"] == i:
            v["remadeDetached"] = v["pv"] not in s["va"]
            s["va"][v["pv"]] = 3

def operator():
    if c["paused"]:
        return
    for i, p in s["pods"].items():
        if not p["up"]:
            make(i)
        elif not p["ready"] and not p.get("full") and not p.get("sick"):
            p["ready"] = True
            for v in s["pvcs"].values():
                if v["instance"] == i and v["pvsize"] == want[v["role"]] and (disk != "blind" or v["remadeDetached"]) and v.get("allocated") != "ControllerResizeInProgress":
                    v["capacity"], v["conditions"] = v["pvsize"], []
                    v.pop("allocated", None)

def disks():
    for v in s["pvcs"].values():
        if disk == "attached":
            v["reads"] = v.get("reads", 0) + 1
            if v["reads"] > 2:
                v["pvsize"] = v["capacity"] = want[v["role"]]
        elif disk == "blind":
            v["pvsize"] = want[v["role"]]
            v["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
        elif disk == "controller":
            v["conditions"] = [{"type": "Resizing"}]
            if v["pv"] not in s["va"]:
                v["pvsize"], v["allocated"] = want[v["role"]], "ControllerResizeInProgress"
        elif disk == "lingering":
            if v["pv"] not in s["va"]:
                v["pvsize"], v["allocated"] = want[v["role"]], "NodeResizePending"
                v["conditions"] = [{"type": "Resizing"}, {"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
            else:
                v["conditions"] = [{"type": "Resizing"}]
        elif disk == "detached":
            if v["pv"] not in s["va"]:
                v["pvsize"] = want[v["role"]]
                v["conditions"] = [{"type": "FileSystemResizePending", "message": "Waiting for user to (re-)start a pod"}]
            else:
                v["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]
        else:
            v["conditions"] = [{"type": "Resizing", "message": "disk must be detached to be resized"}]

if a[:2] == ["get", "cluster"]:
    if not s.get("noCluster"):
        out = json.dumps({"metadata": {"name": "afk-pg", "annotations": {"cnpg.io/reconciliationLoop": "disabled"} if c["paused"] else {}},
                          "spec": {"instances": len(s["pods"]), "storage": {"size": c["data"]}, "walStorage": {"size": c["wal"]}},
                          "status": {"currentPrimary": c["primary"], "instanceNames": sorted(s["pods"])}})
    else:
        code = 1
elif a[:2] == ["get", "pvc"]:
    disks()
    out = json.dumps({"items": [{"metadata": {"name": n, "labels": {"cnpg.io/cluster": "afk-pg", "cnpg.io/instanceName": v["instance"], "cnpg.io/pvcRole": v["role"]}},
                                 "spec": {"volumeName": v["pv"]}, "status": {"capacity": {"storage": v["capacity"]}, "conditions": v["conditions"],
                                 **({"allocatedResourceStatuses": {"storage": v["allocated"]}} if v.get("allocated") else {})}}
                                for n, v in sorted(s["pvcs"].items())]})
elif a[:2] == ["get", "pods"]:
    operator()
    out = json.dumps({"items": [{"metadata": {"name": i, "labels": {"cnpg.io/cluster": "afk-pg", "cnpg.io/instanceName": i, "cnpg.io/podRole": "instance"}},
                                 "status": {"conditions": [{"type": "Ready", "status": "True" if p["ready"] else "False"}]}}
                                for i, p in sorted(s["pods"].items()) if p["up"]]})
elif a[:2] == ["get", "pv"]:
    out = next(v["pvsize"] for v in s["pvcs"].values() if v["pv"] == a[2])
elif a[:2] == ["get", "volumeattachments"]:
    if os.environ.get("VA") == "refused":
        code, out = 1, ""
        sys.stderr.write("volumeattachments.storage.k8s.io is forbidden\n")
    else:
        for pv in list(s["va"]):
            i = next(v["instance"] for v in s["pvcs"].values() if v["pv"] == pv)
            if not s["pods"][i]["up"]:
                s["va"][pv] -= 1
                if s["va"][pv] <= 0:
                    del s["va"][pv]
        out = json.dumps({"items": [{"spec": {"nodeName": "node-" + pv[-1], "source": {"persistentVolumeName": pv}}} for pv in sorted(s["va"])]
                          + [{"spec": {"nodeName": "node-x", "source": {"persistentVolumeName": "pv-other"}}}]})
elif a[0] == "annotate" and not a[3].endswith("=disabled") and (os.environ.get("LIFT") == "never" or (os.environ.get("LIFT") == "once" and not s.get("liftFailed"))):
    # The lift's answer timed out before the server took it.
    s["liftFailed"] = True
    s["events"].append("resume timed out")
    code = 1
elif a[0] == "annotate":
    c["paused"] = a[3].endswith("=disabled")
    s["events"].append("pause" if c["paused"] else "resume")
    # The pause applied, and its answer timed out.
    if os.environ.get("PAUSE") == "timeout" and c["paused"]:
        code = 1
elif a[:2] == ["delete", "pod"]:
    s["pods"][a[2]].update(up=False, ready=False)
    s["events"].append("delete " + a[2])
    operator()
elif a[0] == "exec":
    out = "" if s.get("notStreaming") else "\n".join(i for i, p in sorted(s["pods"].items()) if i != c["primary"] and p["ready"])
elif a[0] == "patch":
    to = json.loads(a[a.index("-p") + 1])["status"]
    s["patches"].append(to)
    c["primary"] = to["targetPrimary"]
    s["events"].append("switchover " + to["targetPrimary"])
s["mostDown"] = max(s.get("mostDown", 0), sum(1 for p in s["pods"].values() if not p["ready"]))
json.dump(s, open(state_file, "w"))
print(out, end="")
sys.exit(code)
`;

interface Opts {
  instances?: number;
  paused?: boolean;
  down?: string;
  sizes?: string;
  noCluster?: boolean;
  /** The data size the live Cluster reads, where it isn't the grown 128Gi. */
  live?: string;
  /** Instances whose claims already read the size. */
  grown?: string[];
  /** An instance that never reads ready, even made again; its claims read the size. */
  sick?: string;
  /** The primary's pg_stat_replication lists no replica as streaming. */
  notStreaming?: boolean;
}

const run = (disk: "attached" | "detached" | "blind" | "lingering" | "controller" | "stuck", call: string, o: Opts & { env?: Record<string, string>; onPath?: boolean } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-pg-grow-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "kubectl"), KUBECTL);
  chmodSync(path.join(dir, "kubectl"), 0o755);
  const names = Array.from({ length: o.instances ?? 2 }, (_, n) => `afk-pg-${n + 1}`);
  const pvcs: Record<string, unknown> = {};
  for (const i of names) {
    const old = o.grown?.includes(i) || o.sick === i ? "128Gi" : (o.sizes ?? "64Gi");
    pvcs[i] = { instance: i, role: "PG_DATA", capacity: old, pvsize: old, pv: `pv-${i}d`, conditions: [] };
    pvcs[`${i}-wal`] = { instance: i, role: "PG_WAL", capacity: "16Gi", pvsize: "16Gi", pv: `pv-${i}w`, conditions: [] };
  }
  const state = {
    cluster: { primary: "afk-pg-1", data: o.live ?? "128Gi", wal: "16Gi", paused: !!o.paused },
    pods: Object.fromEntries(names.map((i) => [i, { up: true, ready: i !== o.down && i !== o.sick, full: i === o.down, sick: i === o.sick }])),
    pvcs,
    va: Object.fromEntries(Object.values(pvcs).map((v) => [(v as { pv: string }).pv, 3])),
    events: [] as string[],
    patches: [] as unknown[],
    noCluster: !!o.noCluster,
    notStreaming: !!o.notStreaming,
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  // Its polls don't sleep: a sleep moves a clock of the test's own, which bounds each wait. The stand-in runs in
  // the script's process, rather than as a process a call, unless onPath asks (AFK-10149).
  const script = [
    ...(o.onPath ? [] : [KUBECTL_IN_PROCESS]),
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(HUB)})`,
    "sys.dont_write_bytecode = True",
    "import pg_grow",
    "clock = [0.0]",
    "import volume_detach",
    // A loaded machine's stand-in is never killed as a hung kubectl would be.
    "volume_detach.CALL_S = 300",
    // A clock of volume_detach's own: patching the time module would move it inside subprocess's own waits too.
    "import types",
    "volume_detach.time = types.SimpleNamespace(sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])",
    call,
  ].join("\n");
  const r = spawnSync("python3", ["-I", "-c", script], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_IN: dir, DISK: disk, ...o.env },
    encoding: "utf8",
  });
  const log = path.join(dir, "calls.log");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...r, calls, state: JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8")) as typeof state & { mostDown: number; pvcs: Record<string, { capacity: string }> } };
};

const apply = (disk: Parameters<typeof run>[0], o: Opts & { force?: boolean; onPath?: boolean; env?: Record<string, string> } = {}) =>
  run(disk, `pg_grow.apply("hub", "afk", "afk-pg", print, force=${o.force ? "True" : "False"})`, o);
const capacities = (r: ReturnType<typeof run>) => Object.fromEntries(Object.entries(r.state.pvcs).map(([n, v]) => [n, v.capacity]));

describe("afk-pg's claims grown by a hub delivery (AFK-9571)", () => {
  // The one case whose kubectl is the stand-in on PATH, a process a call, as the script meets a real one.
  it("waits for the claims alone where the disks grow attached, and stops nothing", () => {
    const r = apply("attached", { onPath: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("✓ afk-pg's claims read the Cluster's size, grown attached");
    expect(r.state.events).toEqual([]);
  });

  it("detaches each instance's disks where they grow only detached: the replica, then the primary after a switchover, never two down", () => {
    const r = apply("detached");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["pause", "delete afk-pg-2", "resume", "switchover afk-pg-2", "pause", "delete afk-pg-1", "resume"]);
    expect(r.state.mostDown).toBe(1);
    expect(r.state.cluster.paused).toBe(false);
    expect(Object.values(capacities(r)).every((c) => c === "128Gi" || c === "16Gi")).toBe(true);
    expect(capacities(r)["afk-pg-1"]).toBe("128Gi");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("✓ afk-pg's claims read the Cluster's size");
  }, SLOW);

  it("writes the switchover as `kubectl cnpg promote` does, once the replica reads ready and streaming", () => {
    const r = apply("detached");
    expect(r.state.patches).toEqual([
      { targetPrimary: "afk-pg-2", targetPrimaryTimestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/), phase: "Switchover in progress", phaseReason: "Switching over to afk-pg-2" },
    ]);
    const patch = r.calls.findIndex((c) => c.startsWith("patch cluster afk-pg --subresource=status"));
    expect(r.calls.slice(0, patch).some((c) => c.startsWith("exec afk-pg-1 -c postgres -- psql"))).toBe(true);
  }, SLOW);

  it("starts each instance again only once no VolumeAttachment holds its disks, where they grew attached but the node couldn't see it", () => {
    const r = apply("blind");
    expect(r.status, r.stderr).toBe(0);
    expect(capacities(r)).toMatchObject({ "afk-pg-1": "128Gi", "afk-pg-2": "128Gi" });
    // Each resume came only after three reads of the attachments emptied them.
    const firstResume = r.calls.indexOf("annotate cluster afk-pg cnpg.io/reconciliationLoop- --overwrite");
    const firstDelete = r.calls.indexOf("delete pod afk-pg-2 --wait=false");
    expect(r.calls.slice(firstDelete, firstResume).filter((c) => c === "get volumeattachments -o json").length).toBeGreaterThanOrEqual(3);
  }, SLOW);

  it("reads a disk grown detached as grown, though its claim keeps Resizing beside FileSystemResizePending (AFK-9854)", () => {
    const r = apply("lingering");
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["pause", "delete afk-pg-2", "resume", "switchover afk-pg-2", "pause", "delete afk-pg-1", "resume"]);
    expect(capacities(r)).toMatchObject({ "afk-pg-1": "128Gi", "afk-pg-2": "128Gi" });
  }, SLOW);

  it("waits while a claim says the controller is still growing its volume, though the PV reads the size (AFK-9854)", () => {
    const r = apply("controller");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("afk-pg-2's disks didn't detach and grow in 300 s");
    expect(r.state.cluster.paused).toBe(false);
  }, SLOW);

  it("gives up where a disk never grows, bringing the instance back, resuming, and saying what the claim and the attachment read", () => {
    const r = apply("stuck");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("afk-pg-2's disks didn't detach and grow in 300 s: no VolumeAttachment held it; afk-pg-2 reads 64.0 GB (Resizing: disk must be detached to be resized)");
    expect(r.stderr).toContain("afk-pg-2 was started again.");
    expect(r.stderr).toContain("Claims short: afk-pg-1 at 64.0 GB of 128.0 GB, afk-pg-2 at 64.0 GB of 128.0 GB");
    expect(r.stderr).not.toContain("still paused");
    expect(r.state.events).toEqual(["pause", "delete afk-pg-2", "resume"]);
    expect(r.state.cluster.paused).toBe(false);
    expect(r.state.pods["afk-pg-2"]).toMatchObject({ up: true, ready: true });
    expect(r.state.cluster.primary).toBe("afk-pg-1");
  }, SLOW);

  it("stops nothing where it can't read VolumeAttachments, saying the cluster-base bundle gives that read", () => {
    const r = run("detached", 'pg_grow.apply("hub", "afk", "afk-pg", print)', { env: { VA: "refused" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("VolumeAttachments can't be read, so nothing was stopped");
    expect(r.stderr).toContain("hub-bundle");
    expect(r.state.events).toEqual([]);
  }, SLOW);

  it("stops nothing where another instance isn't ready, so two are never down at once", () => {
    const r = apply("detached", { sick: "afk-pg-2" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("afk-pg-2 of afk-pg isn't ready, so afk-pg-1 wasn't stopped: two instances are never down at once");
    expect(r.state.events).toEqual([]);
    expect(r.state.mostDown).toBe(1);
    expect(r.state.cluster).toMatchObject({ primary: "afk-pg-1", paused: false });
  }, SLOW);

  it("leaves the primary alone where no replica reads ready and streaming from it", () => {
    const r = apply("detached", { grown: ["afk-pg-2"], notStreaming: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no replica of afk-pg read ready and streaming from afk-pg-1 in 120 s, so the primary wasn't switched over or stopped");
    expect(r.state.events).toEqual([]);
    expect(r.state.patches).toEqual([]);
    expect(r.state.cluster).toMatchObject({ primary: "afk-pg-1", paused: false });
    expect(r.state.pods["afk-pg-1"]).toMatchObject({ up: true, ready: true });
  }, SLOW);

  it("takes an instance already down first, and never takes another down beside it", () => {
    const r = apply("detached", { instances: 3, down: "afk-pg-3" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events.filter((e) => e.startsWith("delete") || e.startsWith("switchover"))).toEqual([
      "delete afk-pg-3",
      "delete afk-pg-2",
      "switchover afk-pg-2",
      "delete afk-pg-1",
    ]);
    expect(r.state.mostDown).toBe(1);
  }, SLOW);

  it("stops the one instance where the Cluster has one, saying the board's database is down meanwhile", () => {
    const r = apply("detached", { instances: 1 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("• afk-pg-1 stops until no VolumeAttachment holds pv-afk-pg-1d, pv-afk-pg-1w: the board's database is down meanwhile");
    expect(r.state.events).toEqual(["pause", "delete afk-pg-1", "resume"]);
  }, SLOW);

  it("lifts the pause where it was applied though its answer timed out, and stops nothing (AFK-11453)", () => {
    const r = apply("detached", { env: { PAUSE: "timeout" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("afk-pg's reconciliation couldn't be paused, so afk-pg-2 wasn't stopped. Claims short:");
    expect(r.state).toMatchObject({ events: ["pause", "resume"], cluster: { paused: false }, pods: { "afk-pg-2": { up: true, ready: true } } });
  }, SLOW);

  it("tries the lift again where its answer timed out, so the instance comes back and the Cluster reads resumed (AFK-11453)", () => {
    const r = apply("detached", { env: { LIFT: "once" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state).toMatchObject({
      events: ["pause", "delete afk-pg-2", "resume timed out", "resume", "switchover afk-pg-2", "pause", "delete afk-pg-1", "resume"],
      cluster: { paused: false },
      pods: { "afk-pg-2": { up: true, ready: true } },
    });
  }, SLOW);

  it("names the instance a pause left on holds down, and where it is the only one, the lift by hand rather than a delivery (AFK-11453)", () => {
    const r = apply("detached", { instances: 1, env: { LIFT: "never" } });
    expect(r.status).not.toBe(0);
    // The words up to the claims, whole: so none send the reader to a delivery.
    expect(r.stderr.split(" Claims short: ")[0]).toBe(
      "afk-pg-1's disks grew. afk-pg's reconciliation is still paused (cnpg.io/reconciliationLoop: disabled), so afk-pg-1, its only instance, stays down, and the board's database with it: " +
        "no delivery can start while it is down, so a person with the cluster's credentials lifts the pause by hand, `kubectl --context hub -n afk annotate cluster afk-pg cnpg.io/reconciliationLoop-`.",
    );
    expect({ events: [...new Set(r.state.events)], paused: r.state.cluster.paused }).toEqual({ events: ["pause", "delete afk-pg-1", "resume timed out"], paused: true });
  }, SLOW);

  it("names the replica a pause left on holds down, and the next delivery or the kubectl that lifts it (AFK-11453)", () => {
    const r = apply("detached", { env: { LIFT: "never" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(
      "afk-pg's reconciliation is still paused (cnpg.io/reconciliationLoop: disabled), so afk-pg-2 stays down and failover stays off: the next hub delivery resumes it, or `kubectl --context hub -n afk annotate cluster afk-pg cnpg.io/reconciliationLoop-` does now.",
    );
  }, SLOW);

  it("has the runbook send a one-instance Cluster's pause left on to a lift by hand, never to a delivery (AFK-11453)", () => {
    for (const text of Object.values(RUNBOOK)) {
      expect(text).toContain("except where afk-pg has one instance: there the pause holds the board's database down, so no delivery can start");
      expect(text).toContain("`kubectl annotate cluster afk-pg cnpg.io/reconciliationLoop-`");
    }
  });

  it("detaches every instance where AFK_PG_GROW_DETACH=always asks, though the disks grew attached, for a proof", () => {
    const r = apply("attached", { force: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.state.events).toEqual(["pause", "delete afk-pg-2", "resume", "switchover afk-pg-2", "pause", "delete afk-pg-1", "resume"]);
  }, SLOW);

  it("does nothing before CloudNativePG has made the Cluster", () => {
    const r = apply("detached", { noCluster: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["get cluster afk-pg -o json"]);
  });

  it("lifts a pause an earlier run left, saying so, and nothing where there is none", () => {
    const r = run("attached", 'pg_grow.resume("hub", "afk", "afk-pg", print)', { paused: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("afk-pg's reconciliation was left paused by an earlier run: resumed");
    expect(r.state.cluster.paused).toBe(false);
    expect(run("attached", 'pg_grow.resume("hub", "afk", "afk-pg", print)').calls).toEqual(["get cluster afk-pg -o json"]);
  });

  it("fits every wait at its bound for two instances inside the delivery Job's deadline, with 20 minutes for the install's other steps", () => {
    const r = run("attached", "print(pg_grow.worst(2))");
    expect(Number(r.stdout) + 20 * 60).toBeLessThanOrEqual(JOB_DEADLINE_S);
  });
});

describe("a hub evaluation's change set for afk-pg's disks (AFK-9571)", () => {
  // The chart renders 128Gi of data and 16Gi of WAL, for two instances.
  const diff = (o: Opts) => run("attached", 'pg_grow.diff("hub", "afk", "afk-pg", "128Gi", "16Gi", "2", print)', o);
  const block = ["### afk-release afk-hub afk /deploy/hub/chart -", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x", ""];
  const nothingRead = (() => {
    throw new Error("no block, so nothing reads the cluster");
  }) as never;

  it("says a grow may restart the instances one at a time, as a restart beside the Cluster's own line", () => {
    const r = diff({ live: "64Gi" });
    expect(r.stdout.trim()).toBe(
      "### afk-restart afk Cluster/afk-pg afk-pg: its data disk grows from 64.0 GB to 128.0 GB; where a claim doesn't grow attached, its 2 instances restart one at a time, replicas first, then one switchover of the primary, with failover paused for at most 12 minutes each time",
    );
    const read = parseInstallOutput([...block, r.stdout].join("\n"));
    expect(read.restarts).toHaveLength(1);
    expect(read.unfinished).toEqual([]);
  });

  it("says the board's database stops where the Cluster has one instance", () => {
    const r = run("attached", 'pg_grow.diff("hub", "afk", "afk-pg", "128Gi", "-", "1", print)', { instances: 1, live: "64Gi" });
    expect(r.stdout).toContain("the board's database stops for at most 17 minutes while its disk detaches");
  });

  it("shows claims an earlier run left short as a line of their own, which alone makes the run apply and reads as a data store's restart", async () => {
    const r = diff({});
    const lines = r.stdout.trim().split("\n");
    expect(lines).toEqual([
      "### afk-unfinished afk Cluster/afk-pg claims short of afk-pg's size, which an earlier run left: afk-pg-1 at 64.0 GB of 128.0 GB, afk-pg-2 at 64.0 GB of 128.0 GB; the run grows them, and where a claim doesn't grow attached, its 2 instances restart one at a time, replicas first, then one switchover of the primary, with failover paused for at most 12 minutes each time",
    ]);
    const items = await changeItems(parseInstallOutput(lines.join("\n") + "\n"), nothingRead, nothingRead);
    expect(items).toHaveLength(1);
    expect(changeText(items)).toMatch(/^\[workload\] Cluster\/afk-pg in afk: running → finishes \(claims short of afk-pg's size/);
    expect(dataStoreRestarts(items)).toEqual(["Cluster/afk-pg in afk restarts a data store"]);
  });

  it("shows a pause an earlier run left as a line of its own, so a delivery runs to lift it", async () => {
    const r = diff({ paused: true, sizes: "128Gi" });
    expect(r.stdout.trim()).toBe("### afk-unfinished afk Cluster/afk-pg afk-pg's reconciliation is paused, left by an earlier run: the run resumes it");
    const items = await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead);
    expect(changeText(items)).toBe("[workload] Cluster/afk-pg in afk: running → finishes (afk-pg's reconciliation is paused, left by an earlier run: the run resumes it)");
  });

  it("says nothing where the sizes hold and every claim reads them, so an unchanged hub reads empty", async () => {
    const r = diff({ sizes: "128Gi" });
    expect(r.stdout).toBe("");
    expect(await changeItems(parseInstallOutput(r.stdout), nothingRead, nothingRead)).toEqual([]);
  });

  it("says nothing before CloudNativePG has made the Cluster", () => {
    expect(diff({ noCluster: true }).stdout).toBe("");
  });
});

describe("deploy/hub/install.sh in diff mode (AFK-9571)", () => {
  // A helm that renders afk-pg's Cluster at 128Gi for two instances, and a kubectl whose live Cluster reads 64Gi.
  const HELM = `#!/usr/bin/env bash
while [ "$1" = --kube-context ]; do shift 2; done
case "$*" in
  *templates/postgres.yaml*) printf 'apiVersion: postgresql.cnpg.io/v1\\nkind: Cluster\\nmetadata:\\n  name: afk-pg\\nspec:\\n  instances: 2\\n  storage:\\n    size: 128Gi\\n  walStorage:\\n    size: 16Gi\\n---\\napiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: other\\ndata:\\n  storage:\\n    size: 1Gi\\n' ;;
  template*) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
exit 0
`;
  const KUBE = `#!/usr/bin/env bash
case "$*" in
  *"get secret afk-internal-ca"*) printf '%s' "$(printf -- '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----\\n' | base64 | tr -d '\\n')" ;;
  *"get cluster afk-pg -o json"*) echo '{"metadata":{"name":"afk-pg"},"spec":{"instances":2,"storage":{"size":"64Gi"},"walStorage":{"size":"16Gi"}},"status":{"currentPrimary":"afk-pg-1"}}' ;;
  *"get pvc -l cnpg.io/cluster=afk-pg -o json"*) echo '{"items":[]}' ;;
esac
exit 0
`;

  it("reads the sizes the chart renders and prints the grow's line after afk-hub's block", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pg-grow-install-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, "bin");
    const inst = path.join(dir, "hub");
    mkdirSync(bin);
    mkdirSync(inst);
    writeFileSync(path.join(bin, "helm"), HELM);
    writeFileSync(path.join(bin, "kubectl"), KUBE);
    for (const f of ["helm", "kubectl"]) chmodSync(path.join(bin, f), 0o755);
    writeFileSync(path.join(inst, "values.yaml"), "name: x\n");
    writeFileSync(
      path.join(inst, "hub.env"),
      "AFK_KUBE_CONTEXT=hub\nAFK_HUB_VALUES=values.yaml\nAFK_CLOUD=aws\nAFK_OPENBAO_KMS_KEY_ID=k\nAFK_AWS_REGION=eu-west-2\nAFK_SNAPSHOT_BUCKET=b\nAFK_SNAPSHOT_PREFIX=p\n",
    );
    // A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
    const hub = hubTree(dir);
    const r = spawnSync("bash", [hub.install, inst], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, AFK_DELIVERY_MODE: "diff" } });
    expect(r.status, r.stderr).toBe(0);
    const read = parseInstallOutput(r.stdout);
    expect(read.blocks.at(-1)!.release?.name).toBe("afk-hub");
    expect(read.restarts).toEqual([
      {
        namespace: "afk",
        what: "Cluster/afk-pg",
        why: "afk-pg: its data disk grows from 64.0 GB to 128.0 GB; where a claim doesn't grow attached, its 2 instances restart one at a time, replicas first, then one switchover of the primary, with failover paused for at most 12 minutes each time",
      },
    ]);
  });
});
