import { describe, expect, it } from "vitest";
import type { CellCommand, CellReadResult } from "../src/lib/cells/types.ts";
import { CELL_READ_SYSTEM } from "../src/lib/cell-read.ts";
import { Agent, readConfig, type CellTaskReport, type Kube } from "./agent.mts";
import { CELL_FENCE_UNREAD, CELL_READ_LINES, CELL_READS_SYSTEM, cellReadMasker, maskPodState, podStateOf } from "./templates.mts";

/**
 * `cell-read` (AFK-7221, the Security lead's AFK-7189): what a cell's agent
 * reads for product afk's sessions' `read_cell`, against a fake cluster.
 * Pods leave reduced to a fixed list of fields, every other client's names
 * are masked before the answer leaves, and nothing is read cluster-wide, nor
 * a Secret, a ConfigMap or a client pod's log.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
});

const TICKET = "boot-ticket-7f3a9c1e5d2b";
const ns = (name: string, client: string, purpose: string) => ({ metadata: { name, labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": client, "afk.dev-squad.com/purpose": purpose } } });

/** A session pod as its spec really is: a boot ticket in its env and args, a Secret volume, annotations. */
const sessionPod = (name: string, namespace: string) => ({
  metadata: { name, namespace, annotations: { "afk.dev-squad.com/ticket": TICKET }, labels: { app: "afk-session" } },
  spec: {
    nodeName: "aks-sessions-1",
    priorityClassName: "afk-cell-fixture-person",
    volumes: [{ name: "creds", secret: { secretName: "session-creds" } }],
    containers: [
      {
        name: "session",
        image: "zot.fixture.example.test/afk/session:1",
        command: ["node", "runner.mts"],
        args: ["--ticket", TICKET],
        env: [{ name: "AFK_BOOT_TICKET", value: TICKET }],
        resources: { requests: { memory: "3Gi", cpu: "1" }, limits: { memory: "4608Mi" } },
      },
    ],
  },
  status: {
    phase: "Running",
    conditions: [{ type: "Ready", status: "True" }],
    containerStatuses: [
      {
        name: "session",
        restartCount: 2,
        state: { running: { startedAt: "2026-11-15T16:00:00Z" } },
        lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
        imageID: `zot.fixture.example.test/afk/session@sha256:${"a".repeat(64)}`,
      },
    ],
  },
});

const now = new Date().toISOString();
function cluster(o: { oldFence?: boolean; objects?: Record<string, Record<string, any>[]> } = {}) {
  const calls: string[] = [];
  const forbid = (p: string) => {
    if (o.oldFence && /namespaces\/(kube-system|external-secrets)\//.test(p)) throw new Error(`${p}: the cluster's API answered 403 forbidden`);
  };
  const objects: Record<string, Record<string, any>[]> = {
    "/api/v1/namespaces/fixture-devs-sessions/pods": [sessionPod("s-ours", "fixture-devs-sessions")],
    "/api/v1/namespaces/fixture-globex-sessions/pods": [sessionPod("s-theirs-41", "fixture-globex-sessions")],
    "/api/v1/namespaces/kube-system/pods": [{ ...sessionPod("coredns-abc", "kube-system"), spec: { ...sessionPod("x", "y").spec, containers: [{ name: "coredns", env: [{ name: "TOKEN", value: TICKET }] }] } }],
    "/api/v1/namespaces/fixture-devs-sessions/events": [
      { involvedObject: { kind: "Pod", name: "s-ours" }, type: "Warning", reason: "FailedScheduling", message: "0/2 nodes are available for s-ours", count: 3, lastTimestamp: now },
    ],
    "/api/v1/namespaces/fixture-globex-sessions/events": [
      { involvedObject: { kind: "Pod", name: "s-theirs-41" }, type: "Warning", reason: "BackOff", message: "Back-off restarting failed container in pod fixture-globex-sessions/s-theirs-41 for Globex", count: 1, lastTimestamp: now },
    ],
    "/api/v1/namespaces/kube-system/events": [{ involvedObject: { kind: "Pod", name: "coredns-abc" }, type: "Normal", reason: "Pulled", message: "pulled", lastTimestamp: now }],
    "/api/v1/namespaces/external-secrets/events": [],
    "/api/v1/namespaces/external-secrets/pods": [],
    "/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=app%3Dafk-cell-agent": [{ metadata: { name: "afk-cell-agent-1" }, spec: { containers: [{ name: "agent" }, { name: "kubectl" }] } }],
    ...o.objects,
  };
  const kube: Kube = {
    async get(p) {
      calls.push(`GET ${p}`);
      forbid(p);
      if (p === "/api/v1/namespaces/kube-system/pods/coredns-abc") return objects["/api/v1/namespaces/kube-system/pods"][0];
      return null;
    },
    async list(p) {
      calls.push(`LIST ${p}`);
      forbid(p);
      if (p.startsWith("/api/v1/namespaces?labelSelector=")) return [ns("fixture-devs-sessions", "devs", "sessions"), ns("fixture-globex-sessions", "globex", "sessions"), ns("afk-cell-fixture", "devs", "own")];
      return objects[p] ?? [];
    },
    async text(p) {
      calls.push(`LOG ${p}`);
      if (p.includes("afk-cell-agent-1/log")) return `2026-11-15T16:00:02Z started s-theirs-41 in fixture-globex-sessions\n2026-11-15T16:00:01Z started s-ours in fixture-devs-sessions\n`;
      if (p.includes("coredns-abc/log")) return `2026-11-15T16:00:03Z [INFO] fixture-globex-sessions/s-theirs-41 resolved\n`;
      return "";
    },
    apply: async (_p, b) => b,
    create: async (_p, b) => b,
    patch: async (_p, b) => b,
    remove: async () => {},
  };
  const agent = new Agent(cfg, kube);
  agent.served.set("devs", { id: "devs", slug: "devs", name: "Dev Squad" });
  agent.served.set("globex", { id: "globex", slug: "globex", name: "Globex" });
  return { agent, calls };
}

const READ = { readerClientId: "devs", sinceSeconds: 3600, tailLines: 100 };

describe("cell-read (AFK-7221)", () => {
  it("reduces each pod to the ruled fields alone: no spec, env, args, volumes or annotations leave the cell", async () => {
    const { agent } = cluster();
    const got = await agent.cellRead({ ...READ, read: "pods" });
    expect(JSON.stringify(got)).not.toContain(TICKET);
    expect(JSON.stringify(got)).not.toMatch(/session-creds|runner\.mts|AFK_BOOT_TICKET|annotations|volumes|"env"|"args"|"image"/);
    const ours = got.pods!.find((p) => p.name === "s-ours")!;
    expect(Object.keys(ours).sort()).toEqual(["conditions", "containers", "name", "namespace", "node", "phase", "priorityClass", "reason"]);
    expect(ours).toMatchObject({ namespace: "fixture-devs-sessions", phase: "Running", node: "aks-sessions-1", priorityClass: "afk-cell-fixture-person", conditions: [{ type: "Ready", status: "True", reason: null }] });
    expect(ours.containers).toEqual([
      { name: "session", init: false, requests: { memory: "3Gi", cpu: "1" }, limits: { memory: "4608Mi" }, restarts: 2, state: "running", reason: null, lastReason: "OOMKilled", lastExitCode: 137, imageDigest: `sha256:${"a".repeat(64)}` },
    ]);
    // A system pod is reduced the same way.
    expect(got.pods!.find((p) => p.name === "coredns-abc")!.containers[0]).not.toHaveProperty("env");
  });

  it("gives a kube-system pod its labels and hostNetwork, masked, and no other namespace's pod either (AFK-10921)", async () => {
    const tunnel = (name: string, hostNetwork: boolean) => ({
      ...sessionPod(name, "kube-system"),
      metadata: { name, namespace: "kube-system", annotations: { note: TICKET }, labels: { app: "konnectivity-agent", "pod-template-hash": "58bff67549", owner: "globex" } },
      spec: { ...sessionPod(name, "kube-system").spec, hostNetwork },
    });
    const labelled = (name: string, namespace: string) => ({ ...sessionPod(name, namespace), metadata: { name, namespace, labels: { app: "eso", tier: "secret-ish" } }, spec: { ...sessionPod(name, namespace).spec, hostNetwork: true } });
    const { agent } = cluster({
      objects: {
        "/api/v1/namespaces/kube-system/pods": [tunnel("konnectivity-agent-a", false), tunnel("konnectivity-agent-b", true)],
        "/api/v1/namespaces/external-secrets/pods": [labelled("eso-1", "external-secrets")],
        "/api/v1/namespaces/fixture-devs-sessions/pods": [labelled("s-ours", "fixture-devs-sessions")],
      },
    });
    const got = await agent.cellRead({ ...READ, read: "pods" });
    const a = got.pods!.find((p) => p.name === "konnectivity-agent-a")!;
    const b = got.pods!.find((p) => p.name === "konnectivity-agent-b")!;
    expect(a).toMatchObject({ hostNetwork: false, labels: { app: "konnectivity-agent", "pod-template-hash": "58bff67549", owner: "[another client 1]" } });
    expect(b.hostNetwork).toBe(true);
    // Labels and the host network alone are added: still no annotation, spec or env.
    expect(Object.keys(a).sort()).toEqual(["conditions", "containers", "hostNetwork", "labels", "name", "namespace", "node", "phase", "priorityClass", "reason"]);
    expect(JSON.stringify(got)).not.toContain(TICKET);
    for (const p of got.pods!.filter((p) => p.namespace !== "kube-system")) {
      expect(p).not.toHaveProperty("labels");
      expect(p).not.toHaveProperty("hostNetwork");
    }
    expect(got.pods!.map((p) => p.name)).toEqual(expect.arrayContaining(["eso-1", "s-ours", "[name]"]));
    expect(JSON.stringify(got)).not.toMatch(/secret-ish|"eso"|globex/i);
    // Decided by the namespace it is read in, whatever the pod's own metadata claims.
    expect(podStateOf(labelled("eso-2", "external-secrets"), "eso-2", "external-secrets")).not.toHaveProperty("labels");
    expect(podStateOf(tunnel("t", true), "t", "kube-system")).toMatchObject({ hostNetwork: true });
    expect(podStateOf({ metadata: {}, spec: {} }, "bare", "kube-system")).toMatchObject({ hostNetwork: false, labels: {} });
  });

  it("masks another client's namespaces and names, numbered, and leaves the reader's own", async () => {
    const { agent } = cluster();
    const got = await agent.cellRead({ ...READ, read: "events" });
    expect(got.namespaces).toEqual(["kube-system", "external-secrets", "fixture-devs-sessions", "[another client 1]-sessions"]);
    const theirs = got.events!.find((e) => e.namespace === "[another client 1]-sessions")!;
    expect(theirs).toMatchObject({ kind: "Pod", name: "[name]", reason: "BackOff", message: "Back-off restarting failed container in pod [another client 1]-sessions/[name] for [another client 1]" });
    expect(got.events!.find((e) => e.namespace === "fixture-devs-sessions")).toMatchObject({ name: "s-ours", message: "0/2 nodes are available for s-ours" });
    expect(JSON.stringify(got)).not.toMatch(/globex|s-theirs-41/i);
    expect(got.masked).toBeGreaterThan(0);
  });

  it("masks another client's slug in a pod's node, priority class, containers and reasons, so grep can't find it (AFK-7517)", async () => {
    const theirs = (p: ReturnType<typeof sessionPod>) => ({
      ...p,
      spec: { ...p.spec, nodeName: "cellglobex-node-efd479", priorityClassName: "afk-cell-globex-person", containers: [{ ...p.spec.containers[0], name: "globex-sidecar", image: "zot.fixture.example.test/products/globex/app:1" }] },
      status: { ...p.status, reason: "Evicted by globex", containerStatuses: [{ ...p.status.containerStatuses[0], name: "globex-sidecar", imageID: `zot.fixture.example.test/products/globex/app@sha256:${"a".repeat(64)}`, state: { waiting: { reason: "globex-wait" } }, lastState: { terminated: { reason: "globex-oom", exitCode: 137 } } }] },
    });
    const { agent } = cluster({
      objects: {
        "/api/v1/namespaces/kube-system/pods": [theirs(sessionPod("coredns-abc", "kube-system"))],
        "/api/v1/namespaces/fixture-globex-sessions/pods": [theirs(sessionPod("s-theirs-41", "fixture-globex-sessions"))],
      },
    });
    const masked = await agent.cellRead({ ...READ, read: "pods" });
    expect(JSON.stringify(masked.pods)).not.toMatch(/globex/i);
    const coredns = masked.pods!.find((p) => p.name === "coredns-abc")!;
    expect(coredns).toMatchObject({ namespace: "kube-system", node: "cell[another client 1]-node-efd479", priorityClass: "afk-cell-[another client 1]-person", reason: "Evicted by [another client 1]" });
    expect(coredns.containers[0]).toMatchObject({ name: "[another client 1]-sidecar", reason: "[another client 1]-wait", lastReason: "[another client 1]-oom", imageDigest: `sha256:${"a".repeat(64)}` });
    // Another client's own pod is masked the same way, beside its name.
    const foreign = masked.pods!.find((p) => p.namespace === "[another client 1]-sessions")!;
    expect(foreign).toMatchObject({ name: "[name]", node: "cell[another client 1]-node-efd479", priorityClass: "afk-cell-[another client 1]-person" });
    expect(masked.masked).toBeGreaterThanOrEqual(6);
  });

  it("takes every string of a pod's state through the mask, but its namespace and image digests", () => {
    const state = podStateOf(sessionPod("s-x", "kube-system"), "s-x", "kube-system");
    const seen: string[] = [];
    maskPodState(state, (t) => (seen.push(t), t));
    const strings = new Set<string>();
    const FLAT = new Set(["requests", "limits", "labels"]);
    const walk = (v: unknown, key = ""): void => {
      if (typeof v === "string" && key !== "namespace" && key !== "imageDigest") strings.add(v);
      else if (Array.isArray(v)) v.forEach((x) => walk(x));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(FLAT.has(k) ? Object.entries(x as object).flat() : x, k);
    };
    walk(state);
    expect(new Set(seen)).toEqual(strings);
  });

  it("masks another client's names in its own log and a system pod's log", async () => {
    const { agent, calls } = cluster();
    const own = await agent.cellRead({ ...READ, read: "agent-log" });
    expect(own.lines).toEqual(["2026-11-15T16:00:01Z afk-cell-agent-1/agent started s-ours in fixture-devs-sessions", "2026-11-15T16:00:02Z afk-cell-agent-1/agent started [name] in [another client 1]-sessions"]);
    expect(calls.filter((c) => c.startsWith("LOG"))).toEqual([expect.stringContaining("/api/v1/namespaces/afk-cell-fixture/pods/afk-cell-agent-1/log?container=agent&")]);
    const sys = await agent.cellRead({ ...READ, read: "pod-log", namespace: "kube-system", pod: "coredns-abc" });
    expect(sys.lines).toEqual(["2026-11-15T16:00:03Z coredns-abc/coredns [INFO] [another client 1]-sessions/[name] resolved"]);
  });

  it("reads the agent's previous container too, marked so, once the kubelet has restarted it (AFK-12618)", async () => {
    const restarted = [{ metadata: { name: "afk-cell-agent-1" }, spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 3 }] } }];
    const { agent, calls } = cluster({ objects: { "/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=app%3Dafk-cell-agent": restarted } });
    const kube = (agent as unknown as { kube: Kube }).kube;
    kube.text = async (p: string) => {
      calls.push(`LOG ${p}`);
      return p.includes("previous=true") ? "2026-11-15T15:59:58Z pushing release/hub, 900 MiB held\n" : "2026-11-15T16:00:01Z started\n";
    };
    const read = await agent.cellRead({ ...READ, read: "agent-log" });
    expect(read.lines).toEqual(["2026-11-15T15:59:58Z afk-cell-agent-1/agent (previous) pushing release/hub, 900 MiB held", "2026-11-15T16:00:01Z afk-cell-agent-1/agent started"]);
    const logs = calls.filter((c) => c.startsWith("LOG"));
    expect(logs).toHaveLength(2);
    expect(logs.filter((c) => c.includes("previous=true"))).toHaveLength(1);
  });

  it("reads no previous container of an agent the kubelet never restarted, nor one whose previous log is gone", async () => {
    const { agent, calls } = cluster();
    await agent.cellRead({ ...READ, read: "agent-log" });
    expect(calls.filter((c) => c.includes("previous=true"))).toEqual([]);
    const restarted = [{ metadata: { name: "afk-cell-agent-1" }, spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 1 }] } }];
    const gone = cluster({ objects: { "/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=app%3Dafk-cell-agent": restarted } });
    const kube = (gone.agent as unknown as { kube: Kube }).kube;
    kube.text = async (p: string) => {
      if (p.includes("previous=true")) throw new Error("previous terminated container \"agent\" in pod \"afk-cell-agent-1\" not found");
      return "2026-11-15T16:00:01Z started\n";
    };
    const read = await gone.agent.cellRead({ ...READ, read: "agent-log" });
    expect(read.lines).toEqual(["2026-11-15T16:00:01Z afk-cell-agent-1/agent started"]);
    expect(read.errors).toEqual([{ where: "afk-cell-agent-1/agent (previous)", error: expect.stringContaining("not found") }]);
  });

  it("names each container whose scan stopped at tailLines, and counts lines read past its most (AFK-8984)", async () => {
    const { agent } = cluster();
    const full = await agent.cellRead({ ...READ, tailLines: 2, read: "agent-log" });
    expect(full.scanFull).toEqual(["afk-cell-agent-1/agent"]);
    expect(full.cut).toBe(0);
    const whole = await agent.cellRead({ ...READ, read: "agent-log" });
    expect(whole.scanFull).toEqual([]);
  });

  it("counts the lines its agent pods' logs held past CELL_READ_LINES, which it read and didn't send (AFK-8984)", async () => {
    const agents = [1, 2].map((n) => ({ metadata: { name: `afk-cell-agent-${n}` }, spec: { containers: [{ name: "agent" }] } }));
    const { agent } = cluster({ objects: { "/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=app%3Dafk-cell-agent": agents } });
    const lines = (n: number, pod: string) => Array.from({ length: n }, (_, i) => `2026-11-15T16:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String(i).padStart(6, "0")}Z ${pod} line ${i}`).join("\n");
    const kube = (agent as unknown as { kube: Kube }).kube;
    kube.text = async (p: string) => lines(CELL_READ_LINES - 1_000, p.includes("agent-1") ? "one" : "two");
    const read = await agent.cellRead({ ...READ, tailLines: CELL_READ_LINES, read: "agent-log" });
    expect(read.lines).toHaveLength(CELL_READ_LINES);
    expect(read.cut).toBe(CELL_READ_LINES - 2_000);
    expect(read.scanFull).toEqual([]);
  });

  it("reads a pod's log only in kube-system and external-secrets, never a client's", async () => {
    const { agent, calls } = cluster();
    await expect(agent.cellRead({ ...READ, read: "pod-log", namespace: "fixture-devs-sessions", pod: "s-ours" })).rejects.toThrow(/only in kube-system and external-secrets/);
    await expect(agent.cellRead({ ...READ, read: "events", namespace: "default" })).rejects.toThrow(/not a namespace this cell reads/);
    expect(calls.some((c) => c.startsWith("LOG"))).toBe(false);
  });

  it("reads nothing cluster-wide, and no Secret or ConfigMap", async () => {
    const { agent, calls } = cluster();
    for (const read of ["agent-log", "events", "pods"] as const) await agent.cellRead({ ...READ, read });
    await agent.cellRead({ ...READ, read: "pod-log", namespace: "kube-system", pod: "coredns-abc" });
    for (const c of calls) {
      expect(c).not.toMatch(/\/(secrets|configmaps)(\/|\?|$)/);
      expect(c).toMatch(/^(LIST|GET|LOG) \/api\/v1\/namespaces(\?labelSelector=|\/)/);
    }
  });

  it("answers the hub's cell-read order with a report naming its task", async () => {
    const { agent } = cluster();
    const reports: CellTaskReport[] = [];
    agent.sendReport = async (_action, r) => void reports.push(r);
    await agent.task({ type: "task", taskId: "t1", action: "cell-read", args: { ...READ, read: "events", namespace: "kube-system" } } as CellCommand);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ taskId: "t1", ok: true });
    expect((reports[0] as { result: CellReadResult }).result.events).toEqual([expect.objectContaining({ namespace: "kube-system", name: "coredns-abc", reason: "Pulled" })]);
  });

  it("says a fence from before the system Roles doesn't carry them yet, rather than a failed read", async () => {
    const { agent } = cluster({ oldFence: true });
    const got = await agent.cellRead({ ...READ, read: "events" });
    expect(got.errors).toEqual([
      { where: "kube-system", error: `${CELL_FENCE_UNREAD} in kube-system yet` },
      { where: "external-secrets", error: `${CELL_FENCE_UNREAD} in external-secrets yet` },
    ]);
    expect(got.events!.map((e) => e.namespace)).toEqual(expect.arrayContaining(["fixture-devs-sessions"]));
    await expect(agent.cellRead({ ...READ, read: "pod-log", namespace: "kube-system", pod: "coredns-abc" })).rejects.toThrow(`${CELL_FENCE_UNREAD} in kube-system yet`);
  });

  it("reads the system namespaces the hub names, one list on both sides of the wire", () => {
    expect([...CELL_READS_SYSTEM]).toEqual([...CELL_READ_SYSTEM]);
  });

  it("masks another client's product slugs the hub sent with its orders", () => {
    const m = cellReadMasker([{ name: "c-zeta-sessions", clientId: "zeta", purpose: "sessions" }], "ours", [{ id: "zeta", slug: "zeta", name: "Zeta Ltd", products: ["zeta-shop"] }]);
    expect(m.mask("building zeta-shop's toolchain").text).toBe("building [another client 1]'s toolchain");
  });

  it("numbers two other clients apart within one answer", () => {
    const m = cellReadMasker(
      [
        { name: "c-zeta-checks", clientId: "zeta", purpose: "checks" },
        { name: "c-alpha-sessions", clientId: "alpha", purpose: "sessions" },
        { name: "c-ours-sessions", clientId: "ours", purpose: "sessions" },
      ],
      "ours",
      [],
    );
    expect(m.namespace("c-alpha-sessions")).toBe("[another client 1]-sessions");
    expect(m.namespace("c-zeta-checks")).toBe("[another client 2]-checks");
    expect(m.namespace("c-ours-sessions")).toBe("c-ours-sessions");
    expect(m.mask("C-ALPHA-SESSIONS and c-zeta-checks/job-9").text).toBe("[another client 1]-sessions and [another client 2]-checks/[name]");
  });
});
