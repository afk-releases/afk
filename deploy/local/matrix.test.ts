import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// deploy/local/matrix.py (AFK-6901): the parts of the version matrix's
// pressure proof that read what came of a Do, run in python3 against
// samples and transcript lines made here. Nothing reaches a sample.
const py = (code: string) => {
  const r = spawnSync("python3", ["-I", "-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(__dirname)}); import matrix\n${code}`], { cwd: tmpdir(), encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
};
const outcome = (samples: unknown[], transcript: string[] = []) =>
  py(`print(json.dumps(matrix.outcome(json.loads(${JSON.stringify(JSON.stringify(samples))}), json.loads(${JSON.stringify(JSON.stringify(transcript))}))))`);
const pod = (o: Record<string, unknown>) => ({ pod: "s-1", uid: "u1", phase: "Running", reason: null, request: 4608, limit: 15000, applied: 4608, resize: [], ended: null, restarts: 0, current: 100, high: null, pressure: null, ...o });
const at = (...pods: Record<string, unknown>[]) => ({ at: "00:00:00", pods: pods.map(pod) });

describe("deploy/local/matrix.py", () => {
  it("reads a pod whose request rose where it ran as grown in place", () => {
    const o = outcome([at({}), at({ request: 7680, applied: 7680 })]);
    expect(o).toMatchObject({ how: "grown in place", asked: 4608, grownTo: 7680, pods: 1 });
  });

  it("reads an evicted pod that came back in another, asking more, as moved", () => {
    const o = outcome([at({ phase: "Failed", reason: "Evicted" }), at({ uid: "u2", pod: "s-2", request: 9216 })]);
    expect(o).toMatchObject({ how: "moved, evicted", backAsking: [9216], pods: 2 });
  });

  it("reads an OOM kill with no pod after it as moved and never back", () => {
    const o = outcome([at({ ended: "OOMKilled" })]);
    expect(o.how).toBe("moved, OOM-killed, and never came back");
  });

  it("takes the hub's stalled line as a move for pressure, ahead of anything the pods say", () => {
    const o = outcome([at({ pressure: { avg10: 80, avg60: 78 } }), at({ uid: "u2", request: 9216 })], ["status: moved: stalled under memory pressure, full at 78% for 10 min · back asking 9 GiB"]);
    expect(o.how).toBe("moved, stalled under memory pressure");
    expect(o.lines).toHaveLength(1);
  });

  it("reads a pod whose runner never said hello as never ran, with its container's last words", () => {
    const s = [at({}), { ...at({}), never: "/bin/sh: 2: /opt/afk/bin/node: not found" }];
    expect(outcome(s, ["status: {\"status\": \"starting\"}"]).how).toBe("never ran: its runner never said hello (/bin/sh: 2: /opt/afk/bin/node: not found)");
  });

  it("reads a resize the kubelet deferred, with no move, as held where it was", () => {
    const o = outcome([at({}), at({ request: 7936, resize: ["PodResizePending:Deferred"] })]);
    expect(o.how).toBe("held where it was, its resize deferred");
  });

  it("reads full pressure with no move as slowed, and a pod that held as held", () => {
    expect(outcome([at({ pressure: { avg10: 40, avg60: 20 } })]).how).toBe("slowed");
    expect(outcome([at({})]).how).toBe("held where it was");
  });

  it("names a pod's cgroup as the kubelet's systemd driver does under kind's root, by QoS class and uid", () => {
    const of = (qos: string) => py(`print(json.dumps(matrix.pod_cgroup({"status": {"qosClass": "${qos}"}, "metadata": {"uid": "a-b"}})))`);
    expect(of("Burstable")).toBe("/sys/fs/cgroup/kubelet.slice/kubelet-kubepods.slice/kubelet-kubepods-burstable.slice/kubelet-kubepods-burstable-poda_b.slice");
    expect(of("Guaranteed")).toBe("/sys/fs/cgroup/kubelet.slice/kubelet-kubepods.slice/kubelet-kubepods-poda_b.slice");
  });

  it("reads memory.pressure's full line and Kubernetes' quantities", () => {
    expect(py(`print(json.dumps(matrix.full_pressure("some avg10=1.00 avg60=2.00 avg300=0 total=1\\nfull avg10=78.50 avg60=60.00 avg300=1 total=2")))`)).toEqual({ avg10: 78.5, avg60: 60 });
    expect(py(`print(json.dumps([matrix.bytes_of(q) for q in ["4608Mi", "16Gi", "1024", "nonsense", None]]))`)).toEqual([4608 * 2 ** 20, 16 * 2 ** 30, 1024, null, null]);
  });

  it("scripts a Do that allocates, then closes its own todo, on each turn a move brings it back for", () => {
    const s = py(`print(json.dumps(matrix.script(6144, 300)))`);
    expect(s.turns).toHaveLength(3);
    for (const turn of s.turns) {
      expect(turn[0]).toEqual({ allocate: { mib: 6144, seconds: 300 } });
      expect(turn.at(-1)).toMatchObject({ tool: "close_todo", input: { todo_id: "{{step:1:stdout}}" } });
    }
  });
});
