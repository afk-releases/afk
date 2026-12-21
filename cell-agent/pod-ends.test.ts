import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { podEnds } from "../src/lib/cells/session-report";
import { Agent, clientManifests, namespacesOf, podEndOf, preemptedBy, preemptorOf, podsOf, podsScalingUp, poolPodsOf, podWait, queueDepthOf, learnedPercentileOf, quotaPodsOf, readConfig, sessionSandbox, SESSION_GRACE_S, SESSION_PID1, type Kube, type SandboxArgs } from "./agent.mts";

// A session that stops cleanly and comes back after its pod goes (AFK-2624).

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
};
const sessions = { memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" };
const cfg = readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) });
const client = { id: "c1", slug: "personal", name: "Personal" };
const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const args: SandboxArgs = {
  clientId: "c1",
  session,
  name: `s-${session}`.slice(0, 42),
  job: "do",
  product: "afk",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "2048Mi" }, limits: { cpu: "2000m", memory: "2048Mi" } },
  memoryBytes: 2048 * 1024 ** 2,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
};

describe("a session's pod", () => {
  it("forwards a stop signal to its runner and gives it a minute, on every cell", () => {
    const pod = sessionSandbox(cfg, client, args).spec.podTemplate.spec;
    expect(pod.terminationGracePeriodSeconds).toBe(SESSION_GRACE_S);
    expect(pod.containers[0].command).toEqual(["/bin/sh", "-c", SESSION_PID1]);
    expect(SESSION_PID1).toContain("trap 'kill -TERM $r");
  });

  it("leaves no core file when a process in the pod crashes (AFK-4453)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pid1-"));
    try {
      // The pod's first process up to its runner, then what its shell reads and a crash under it.
      const setup = SESSION_PID1.split("\n").filter((l) => !l.includes("runner.mts") && !l.startsWith("trap") && !l.startsWith("wait") && !l.startsWith("while"));
      expect(setup).toEqual(["ulimit -c 0"]);
      const r = spawnSync("/bin/sh", ["-c", `${setup.join("\n")}\nsh -c 'ulimit -Sc; ulimit -Hc; ulimit -c unlimited 2>/dev/null || echo held'\n"${process.execPath}" -e "process.abort()"`], { cwd: dir, encoding: "utf8" });
      expect(r.stdout.split("\n").slice(0, 3)).toEqual(["0", "0", "held"]);
      expect(readdirSync(dir).filter((f) => f.startsWith("core"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never restarts", () => {
    expect(sessionSandbox(cfg, client, args).spec.podTemplate.spec.restartPolicy).toBe("Never");
  });
});

describe("why a session's pod ended", () => {
  const pod = (over: { spec?: Record<string, any>; status?: Record<string, any>; metadata?: Record<string, any> }) => ({
    metadata: { name: args.name, uid: "u1", ...over.metadata },
    spec: { restartPolicy: "Never", containers: [{ name: "session", resources: { limits: { memory: "2Gi" } } }], ...over.spec },
    status: { phase: "Running", ...over.status },
  });
  const disrupted = (reason: string) => ({ conditions: [{ type: "DisruptionTarget", status: "True", reason, lastTransitionTime: "2026-10-28T05:00:00Z" }] });

  it("is nothing while it runs", () => {
    expect(podEndOf(pod({}), session)).toBeNull();
  });

  it("is an OOM kill where its session container was killed and won't restart, with its limit", () => {
    const killed = { phase: "Failed", containerStatuses: [{ name: "session", state: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-10-28T05:01:00Z" } } }] };
    expect(podEndOf(pod({ status: killed }), session)).toEqual({ key: "u1/oom_killed", session, reason: "oom_killed", at: "2026-10-28T05:01:00Z", limitBytes: 2 * 1024 ** 3, message: null });
  });

  it("is an OOM kill too where a pod from before restarted its session container in place (AFK-3978)", () => {
    const restarted = {
      phase: "Running",
      containerStatuses: [{ name: "session", restartCount: 1, state: { running: { startedAt: "2026-10-28T05:01:02Z" } }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-10-28T05:01:00Z" } } }],
    };
    expect(podEndOf(pod({ spec: { restartPolicy: "Always" }, status: restarted }), session)).toEqual({ key: "u1/oom_killed", session, reason: "oom_killed", at: "2026-10-28T05:01:00Z", limitBytes: 2 * 1024 ** 3, message: null });
    // A sidecar's kill, or a session container's last end for another reason, is not its pod's.
    const sidecar = { phase: "Running", containerStatuses: [{ name: "postgres", lastState: { terminated: { reason: "OOMKilled", finishedAt: "2026-10-28T05:01:00Z" } } }, { name: "session", state: { running: {} } }] };
    expect(podEndOf(pod({ spec: { restartPolicy: "Always" }, status: sidecar }), session)).toBeNull();
    const errored = { phase: "Running", containerStatuses: [{ name: "session", state: { running: {} }, lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: "2026-10-28T05:01:00Z" } } }] };
    expect(podEndOf(pod({ spec: { restartPolicy: "Always" }, status: errored }), session)).toBeNull();
  });

  it("is an eviction by its status or the kubelet's disruption", () => {
    expect(podEndOf(pod({ status: { phase: "Failed", reason: "Evicted" } }), session)?.reason).toBe("evicted");
    expect(podEndOf(pod({ status: disrupted("TerminationByKubelet") }), session)?.reason).toBe("evicted");
  });

  it("carries the kubelet's words for an eviction, from the pod or its disruption, and none otherwise (AFK-4213)", () => {
    const words = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi". ';
    expect(podEndOf(pod({ status: { phase: "Failed", reason: "Evicted", message: words } }), session)?.message).toBe(words);
    const condition = { conditions: [{ ...disrupted("TerminationByKubelet").conditions[0], message: "The node was low on resource: ephemeral-storage." }] };
    expect(podEndOf(pod({ status: condition }), session)?.message).toBe("The node was low on resource: ephemeral-storage.");
    expect(podEndOf(pod({ status: { phase: "Failed", reason: "Evicted" } }), session)?.message).toBeNull();
    expect(podEndOf(pod({ status: { ...disrupted("PreemptionByScheduler"), message: "preempted" } }), session)?.message).toBeNull();
  });

  it("keeps an eviction's words across the wire to the hub (AFK-4213)", () => {
    const words = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi". ';
    const end = podEndOf(pod({ status: { phase: "Failed", reason: "Evicted", message: words } }), session)!;
    const heard = podEnds(JSON.parse(JSON.stringify({ ends: [end] }))).ends;
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ session, reason: "evicted", message: 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".' });
  });

  it("is a preemption, a lost node, or a drain's deletion by the disruption named", () => {
    expect(podEndOf(pod({ metadata: { deletionTimestamp: "2026-10-28T05:00:00Z" }, status: disrupted("PreemptionByScheduler") }), session)).toMatchObject({ reason: "preempted", at: "2026-10-28T05:00:00Z" });
    expect(podEndOf(pod({ status: disrupted("DeletionByTaintManager") }), session)?.reason).toBe("node_lost");
    expect(podEndOf(pod({ status: disrupted("EvictionByEvictionAPI") }), session)?.reason).toBe("deleted");
  });

  it("is a deletion where it goes with no reason it names", () => {
    expect(podEndOf(pod({ metadata: { deletionTimestamp: "2026-10-28T05:02:00Z" } }), session)).toMatchObject({ key: "u1/deleted", reason: "deleted", at: "2026-10-28T05:02:00Z" });
  });
});

describe("the agent's watch of its session pods", () => {
  /** What the API holds beside the Sandbox (AFK-14624): the namespace's events by the path asked, and pods by their path; `fails` throws on any read of them. */
  type World = { events?: Record<string, any>[]; pods?: Record<string, Record<string, any>>; listed?: Record<string, any>[]; fails?: boolean; podsFail?: boolean; asked?: string[] };
  function cell(sandboxMode: "Running" | "Suspended", world: World = {}) {
    const sb = sessionSandbox(cfg, client, args);
    sb.spec.operatingMode = sandboxMode;
    const events: [string, Record<string, any>][] = [];
    let emit: ((type: string, o: Record<string, any>) => void) | null = null;
    const kube: Kube = {
      get: async (p) => {
        if (!p.includes("/pods/")) return sb;
        if (world.fails || world.podsFail) throw new Error("forbidden");
        return world.pods?.[p] ?? null;
      },
      apply: async (_p, b) => b,
      create: async (_p, b) => b,
      patch: async (_p, b) => b,
      remove: async () => {},
      list: async (p) => {
        if (p.includes("/sandboxes")) return [sb];
        // A namespace's whole list of pods, as a preemptor named by its uid alone is looked for.
        const all = /^\/api\/v1\/namespaces\/([^/]+)\/pods$/.exec(p);
        if (all) return (world.listed ?? []).filter((x) => x.metadata?.namespace === all[1]);
        if (!p.includes("/events")) return [];
        if (!p.includes("Preempted")) return [];
        world.asked?.push(p);
        if (world.fails) throw new Error("forbidden");
        return world.events ?? [];
      },
      text: async () => "",
      watch: (_p, onEvent) => {
        emit = onEvent;
        for (const [t, o] of events) onEvent(t, o);
        return new Promise(() => {});
      },
    };
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    // Its looks for a preemptor's event, a moment apart rather than seconds.
    agent.preemptorWaitsMs = [0, 1, 1];
    const sent: unknown[] = [];
    agent.call = (async (_o: string, route: string, body: { ends: { key: string }[] }) => {
      sent.push({ route, body });
      return { taken: body.ends.map((e) => e.key) };
    }) as Agent["call"];
    return { agent, sb, sent, fire: (t: string, o: Record<string, any>) => emit!(t, o) };
  }
  const gone = (reason: string) => ({ metadata: { name: args.name, uid: "u9", deletionTimestamp: "2026-10-28T05:00:00Z" }, spec: { restartPolicy: "Never", containers: [] }, status: { conditions: [{ type: "DisruptionTarget", status: "True", reason, lastTransitionTime: "2026-10-28T05:00:00Z" }] } });

  // Once its looks for the scheduler's event end (AFK-14624), not at once: with no event, its preemptor is null.
  it("sends a preemption to the hub once its preemptor is looked for, and not again once it was taken", async () => {
    const { agent, sent, fire } = cell("Running");
    const report = await agent.sessionReport();
    expect(report!.placement).toBe("kubernetes");
    fire("MODIFIED", gone("PreemptionByScheduler"));
    fire("DELETED", gone("PreemptionByScheduler"));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [{ key: "u9/preempted", session, reason: "preempted", at: "2026-10-28T05:00:00Z", limitBytes: null, message: null, preemptor: null }] } }]);
    expect(agent.podEndsPending.size).toBe(0);
    expect(agent.podEndsTaken.has("u9/preempted")).toBe(true);
  });

  const spaces = namespacesOf(cfg, client);
  const preempted = (related: Record<string, any> | null, message = "Preempted by pod 6f1c2a54-0b8e-4d0e-9a51-3f3c1e2b7d10 on node aks-burst-1") => ({
    reason: "Preempted",
    message,
    involvedObject: { kind: "Pod", uid: "u9" },
    ...(related ? { related } : {}),
  });
  const landing = { metadata: { name: "afk-check-0a1b2c3d", namespace: spaces.checks, labels: { "afk.dev-squad.com/task": "check" } }, spec: { priorityClassName: "afk-cell-fixture-landing" } };

  it("sends a preemption once, with its preemptor, though the watch sees it twice and a poll sees it too (AFK-14624)", async () => {
    const asked: string[] = [];
    const { agent, sent, fire } = cell("Running", {
      asked,
      events: [preempted({ kind: "Pod", namespace: spaces.checks, name: "afk-check-0a1b2c3d", uid: "6f1c2a54-0b8e-4d0e-9a51-3f3c1e2b7d10" })],
      pods: { [`/api/v1/namespaces/${spaces.checks}/pods/afk-check-0a1b2c3d`]: landing },
    });
    await agent.sessionReport();
    fire("MODIFIED", gone("PreemptionByScheduler"));
    fire("DELETED", gone("PreemptionByScheduler"));
    await agent.lookForOomKills(spaces.sessions, new Map([[args.name, session]]), Date.now(), [gone("PreemptionByScheduler")]);
    await agent.sendPodEnds();
    await new Promise((r) => setTimeout(r, 30));
    expect(asked).toEqual([`/api/v1/namespaces/${spaces.sessions}/events?fieldSelector=${encodeURIComponent("involvedObject.uid=u9,reason=Preempted")}`]);
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [expect.objectContaining({ key: "u9/preempted", preemptor: { kind: "check", class: "landing", run: "0a1b2c3d" } })] } }]);
    // Across the wire, the hub's reader keeps it whole.
    const heard = podEnds(JSON.parse(JSON.stringify((sent[0] as { body: unknown }).body))).ends;
    expect(heard[0].preemptor).toEqual({ kind: "check", class: "landing", run: "0a1b2c3d" });
  });

  it("looks again while the scheduler's event is not yet recorded, and sends what it read once it shows (AFK-14624)", async () => {
    const asked: string[] = [];
    const world: World = { asked, events: [] };
    const { agent, sent, fire } = cell("Running", world);
    await agent.sessionReport();
    agent.preemptorWaitsMs = [0, 20, 1];
    fire("DELETED", gone("PreemptionByScheduler"));
    await new Promise((r) => setTimeout(r, 5));
    world.events = [preempted({ kind: "Pod", namespace: spaces.sessions, name: "s-other" })];
    await new Promise((r) => setTimeout(r, 40));
    expect(asked).toHaveLength(2);
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [expect.objectContaining({ preemptor: { kind: "other", class: null } })] } }]);
  });

  it("sends a preemption with a null preemptor where reading the events fails, and with what it read where reading the pod fails (AFK-14624)", async () => {
    const { agent, sent, fire } = cell("Running", { fails: true });
    await agent.sessionReport();
    fire("DELETED", gone("PreemptionByScheduler"));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [expect.objectContaining({ key: "u9/preempted", preemptor: null })] } }]);
    expect(agent.podEndsLooking.size).toBe(0);
    // Its events read and its preemptor's pod refused, as a pod outside the namespaces it serves is: its kind by its namespace, no class.
    const { agent: refused } = cell("Running", { podsFail: true, events: [preempted({ kind: "Pod", namespace: spaces.checks, name: "afk-check-0a1b2c3d" })] });
    expect(await refused.preemptorFor(spaces.sessions, gone("PreemptionByScheduler"))).toEqual({ kind: "check", class: null, run: "0a1b2c3d" });
  });

  it("finds a preemptor named by its uid alone among the pods of the namespaces it serves, and reads one it can't find as other (AFK-14624)", async () => {
    const uid = "6f1c2a54-0b8e-4d0e-9a51-3f3c1e2b7d10";
    const asked: string[] = [];
    const { agent, sent, fire } = cell("Running", {
      asked,
      events: [preempted(null)],
      listed: [
        { metadata: { name: "s-other", namespace: spaces.sessions, uid: "11111111-2222-4333-8444-555555555555", labels: { app: "afk-session" } }, spec: {} },
        { ...landing, metadata: { ...landing.metadata, uid } },
      ],
    });
    await agent.sessionReport();
    const said = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      fire("DELETED", gone("PreemptionByScheduler"));
      await new Promise((r) => setTimeout(r, 30));
      // Its log names the preemptor's kind and class, never its namespace or run.
      expect(said.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("its pod ended"))).toEqual([expect.stringContaining(`session ${session}: its pod ended, preempted, by check in landing`)]);
    } finally {
      said.mockRestore();
    }
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [expect.objectContaining({ key: "u9/preempted", preemptor: { kind: "check", class: "landing", run: "0a1b2c3d" } })] } }]);
    // A uid in no namespace it serves, such as a pod of the cluster's own, is other with no class.
    const { agent: elsewhere } = cell("Running", { events: [preempted(null)], listed: [] });
    expect(await elsewhere.preemptorFor(spaces.sessions, gone("PreemptionByScheduler"))).toEqual({ kind: "other", class: null });
  });

  it("sends a preemption at once, with no preemptor, where nothing names the pod it was seen on", async () => {
    const { agent, sent } = cell("Running");
    agent.notePodEnd({ key: "u5/preempted", session, reason: "preempted", at: "2026-10-28T05:00:00Z", limitBytes: null, message: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [{ key: "u5/preempted", session, reason: "preempted", at: "2026-10-28T05:00:00Z", limitBytes: null, message: null }] } }]);
  });

  it("sends an OOM kill at once, though a pod from before restarted its container in place (AFK-3978)", async () => {
    const { agent, sent, fire } = cell("Running");
    await agent.sessionReport();
    fire("MODIFIED", {
      metadata: { name: args.name, uid: "u6" },
      spec: { restartPolicy: "Always", containers: [{ name: "session", resources: { limits: { memory: "1536Mi" } } }] },
      status: { phase: "Running", containerStatuses: [{ name: "session", restartCount: 1, state: { running: {} }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-10-31T05:01:00Z" } } }] },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([{ route: "/api/cells/agent/pod-ends", body: { ends: [{ key: "u6/oom_killed", session, reason: "oom_killed", at: "2026-10-31T05:01:00Z", limitBytes: 1536 * 1024 ** 2, message: null }] } }]);
  });

  it("leaves out a deletion its own suspend made", async () => {
    const { agent, sent, fire } = cell("Running");
    await agent.sessionReport();
    // The hub suspended it after the last report read it running.
    (await agent.kube.get(""))!.spec.operatingMode = "Suspended";
    fire("DELETED", { metadata: { name: args.name, uid: "u8", deletionTimestamp: "2026-10-28T05:00:00Z" }, spec: { containers: [] }, status: {} });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([]);
  });

  it("keeps an end the hub didn't take, and sends it again", async () => {
    const { agent, sent } = cell("Running");
    agent.call = (async () => {
      throw new Error("the hub is away");
    }) as Agent["call"];
    agent.notePodEnd({ key: "u7/evicted", session, reason: "evicted", at: "2026-10-28T05:00:00Z", limitBytes: null, message: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(agent.podEndsPending.size).toBe(1);
    agent.call = (async (_o: string, _r: string, body: { ends: { key: string }[] }) => (sent.push(body), { taken: body.ends.map((e) => e.key) })) as Agent["call"];
    await agent.sendPodEnds();
    expect(agent.podEndsPending.size).toBe(0);
    expect(sent).toHaveLength(1);
  });
});

describe("a session pod's wait (AFK-2627)", () => {
  it("is for a node where the cluster's autoscaler says it is adding one for the pod, and for room otherwise", () => {
    const at = "2026-11-08T10:00:00Z";
    const scaling = podsScalingUp([
      { reason: "TriggeredScaleUp", lastTimestamp: at, involvedObject: { kind: "Pod", name: "s-a" } },
      { reason: "Nominated", lastTimestamp: at, involvedObject: { kind: "Pod", name: "s-b" } },
      { reason: "FailedScheduling", lastTimestamp: at, involvedObject: { kind: "Pod", name: "s-c" } },
      { reason: "TriggeredScaleUp", lastTimestamp: at, involvedObject: { kind: "Node", name: "s-d" } },
    ]);
    expect([...scaling]).toEqual(["s-a", "s-b"]);
    expect(["s-a", "s-b", "s-c", "s-d"].map((p) => podWait(p, scaling))).toEqual(["node", "node", "room", "room"]);
    expect(podWait("s-a", null)).toBe("room");
  });

  it("is for room once the autoscaler's newest word on the pod says it adds no node (AFK-4037)", () => {
    const scaling = podsScalingUp([
      { reason: "TriggeredScaleUp", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-capped" } },
      { reason: "NotTriggerScaleUp", lastTimestamp: "2026-11-08T10:01:00Z", involvedObject: { kind: "Pod", name: "s-capped" } },
      { reason: "NotTriggerScaleUp", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-grown" } },
      { reason: "TriggeredScaleUp", lastTimestamp: "2026-11-08T10:02:00Z", involvedObject: { kind: "Pod", name: "s-grown" } },
      // The cloud refused the node it asked for (AFK-5383).
      { reason: "TriggeredScaleUp", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-refused" } },
      { reason: "FailedScaleUp", lastTimestamp: "2026-11-08T10:03:00Z", involvedObject: { kind: "Pod", name: "s-refused" } },
    ]);
    expect([...scaling]).toEqual(["s-grown", "s-refused"]);
    expect(podWait("s-capped", scaling)).toBe("room");
  });

  it("is for a node, which its hub counts against the hello, where its pool can't grow now (AFK-5797)", () => {
    const scaling = podsScalingUp([
      // The cloud refused the node it asked for (AFK-5383).
      { reason: "TriggeredScaleUp", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-refused" } },
      { reason: "FailedScaleUp", lastTimestamp: "2026-11-08T10:03:00Z", involvedObject: { kind: "Pod", name: "s-refused" } },
      { reason: "NotTriggerScaleUp", message: "pod didn't trigger scale-up: 1 in backoff after failed scale-up", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-backoff" } },
      { reason: "NotTriggerScaleUp", message: "pod didn't trigger scale-up: 1 max node group size reached", lastTimestamp: "2026-11-08T10:00:00Z", involvedObject: { kind: "Pod", name: "s-full" } },
    ]);
    expect(["s-refused", "s-backoff", "s-full"].map((p) => podWait(p, scaling))).toEqual(["node", "node", "room"]);
  });

  it("takes its queue depth from the cell's values as a whole number from 1 to 100", () => {
    expect([2, "3", 100].map(queueDepthOf)).toEqual([2, 3, 100]);
    expect([0, 101, 2.5, "", "two", null, undefined].map(queueDepthOf)).toEqual([null, null, null, null, null, null, null]);
  });

  it("keeps in its config the queue depth its values name, and none that isn't one", () => {
    expect(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "12Gi", queueDepth: 3 }) }).sessions?.queueDepth).toBe(3);
    expect(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "12Gi", queueDepth: 0 }) }).sessions).not.toHaveProperty("queueDepth");
  });

  it("takes the percentile its sessions are sized at from the cell's values, from 50 to 99, and reports it to its hub (AFK-13695)", async () => {
    expect([50, "75", 99].map(learnedPercentileOf)).toEqual([50, 75, 99]);
    expect([49, 100, 62.5, "", "p95", null, undefined].map(learnedPercentileOf)).toEqual([null, null, null, null, null, null, null]);
    const kube = { list: async () => [], text: async () => "", watch: () => new Promise(() => {}) } as unknown as Kube;
    const report = (sessions: object) => new Agent(readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) }), kube).sessionReport();
    expect((await report({ memory: "12Gi", learnedPercentile: 60 }))?.learnedPercentile).toBe(60);
    expect((await report({ memory: "12Gi" }))?.learnedPercentile).toBeUndefined();
  });

  it("takes its sessions pod limit from the cell's values as a whole number from 1 to 150,000 (AFK-7831, AFK-7852)", () => {
    expect([1, "64", 1000, 150_000].map(podsOf)).toEqual([1, 64, 1000, 150_000]);
    expect([0, 150_001, 2.5, "", "forty", null, undefined].map(podsOf)).toEqual([null, null, null, null, null, null, null]);
    expect(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "12Gi", pods: 64 }) }).sessions?.pods).toBe(64);
    expect(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "12Gi" }) }).sessions?.pods).toBeUndefined();
  });

  it("makes an unset sessions pod limit the most pods its pools' nodes can run, both pools together (AFK-7852)", () => {
    const sessions = JSON.stringify({ memory: "" });
    const pooled = (burst: object, steady?: object) =>
      readConfig({ ...env, CELL_SESSIONS: sessions, CELL_POOL_NODE: JSON.stringify(burst), ...(steady ? { CELL_STEADY_NODE: JSON.stringify(steady) } : {}) }).sessions?.pods;
    // Each node runs what its kubelet runs: 250 named, Kubernetes' 110 unnamed.
    expect(pooled({ memory: "57Gi", most: 3, pods: 250 })).toBe(750);
    expect(pooled({ memory: "57Gi", most: 3 })).toBe(330);
    expect(pooled({ memory: "11Gi", most: 2, pods: 250 }, { memory: "12Gi", most: 1, pods: 30 })).toBe(530);
    expect(poolPodsOf({ memory: "11Gi", most: 2, pods: "0" })).toBe(220);
    expect(poolPodsOf({ memory: "" })).toBe(0);
    // A pool that can make no node gives no figure, and the quota is the pods its nodes report (`nodePods`, AFK-8992).
    expect(pooled({ memory: "57Gi", most: 0 })).toBeUndefined();
    // A cell's own figure stands over it, and the derived one never reads past what the hub reads.
    expect(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "", pods: 60 }), CELL_POOL_NODE: JSON.stringify({ memory: "57Gi", most: 3, pods: 250 }) }).sessions?.pods).toBe(60);
    expect(pooled({ memory: "57Gi", most: 1000, pods: 250 })).toBe(150_000);
    const quota = clientManifests(readConfig({ ...env, CELL_SESSIONS: sessions, CELL_POOL_NODE: JSON.stringify({ memory: "57Gi", most: 3, pods: 250 }) }), { id: "c1", slug: "personal", name: "Personal" }, "sessions").find((x) => x.body.kind === "ResourceQuota")!;
    expect(quota.body.spec.hard).toEqual({ pods: "750" });
  });

  it("counts the pods its quota counts, from the quota's status, else every pod that hasn't ended (AFK-7831)", () => {
    const pods = [{ status: { phase: "Running" } }, { status: { phase: "Pending" } }, { status: { phase: "Succeeded" } }, { status: { phase: "Failed" } }];
    expect(quotaPodsOf({ status: { used: { pods: "5" } } }, pods)).toBe(5);
    expect(quotaPodsOf(null, pods)).toBe(2);
    expect(quotaPodsOf({ status: {} }, pods)).toBe(2);
    expect(quotaPodsOf(null, null)).toBeNull();
  });
});

describe("what preempted a session's pod (AFK-14624)", () => {
  const spaces = namespacesOf(cfg, client);
  const other = { id: "c2", slug: "globex", name: "Globex" };
  const theirs = namespacesOf(cfg, other);
  const clients = [client, other];
  const pod = (labels: Record<string, string>, cls?: string) => ({ metadata: { labels }, spec: cls ? { priorityClassName: cls } : {} });

  it("is the event's related pod, else the pod its message names, else a uid alone, else none", () => {
    expect(preemptedBy({ related: { kind: "Pod", namespace: "fixture-acme-checks", name: "afk-check-0a1b2c3d", uid: "x" }, message: "Preempted by pod x on node n" })).toEqual({ namespace: "fixture-acme-checks", name: "afk-check-0a1b2c3d" });
    expect(preemptedBy({ message: "Preempted by fixture-acme-sessions/s-0b9183c8 on node aks-burst-1" })).toEqual({ namespace: "fixture-acme-sessions", name: "s-0b9183c8" });
    expect(preemptedBy({ message: "Preempted by pod fixture-acme-builds/build-1 on node aks-burst-1" })).toEqual({ namespace: "fixture-acme-builds", name: "build-1" });
    // Kubernetes 1.36's scheduler writes no `related`, and names the preemptor by its uid alone.
    expect(preemptedBy({ related: null, message: "Preempted by pod 6f1c2a54-0b8e-4d0e-9a51-3f3c1e2b7d10 on node aks-burst-1" })).toEqual({ uid: "6f1c2a54-0b8e-4d0e-9a51-3f3c1e2b7d10" });
    expect(preemptedBy({ message: "Preempted by pod not-a-uid on node aks-burst-1" })).toEqual({});
    expect(preemptedBy({ related: { namespace: "Not/A Namespace", name: "../x" }, message: "something else" })).toEqual({});
    expect(preemptedBy({ message: "Scheduled" })).toBeNull();
  });

  it("is a session, with its id for the hub to name its job, and its class's own word", () => {
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.sessions, name: "s-x" }, pod({ "afk.dev-squad.com/session": session, app: "afk-session" }, "afk-cell-fixture-conversation"))).toEqual({ kind: "session", class: "conversation", session });
    // Its pod gone, the Sandbox it was in still names its session.
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.sessions, name: "s-x" }, null, session)).toEqual({ kind: "session", class: null, session });
  });

  it("is a check with its run only where it is the preempted session's client's, and an eval, a build, a delivery or an environment by its labels or namespace", () => {
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.checks, name: "afk-check-0a1b2c3d-retry" }, null)).toEqual({ kind: "check", class: null, run: "0a1b2c3d" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: theirs.checks, name: "afk-check-0a1b2c3d" }, pod({ "afk.dev-squad.com/task": "check" }, "afk-cell-fixture-check"))).toEqual({ kind: "check", class: "check" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.sessions, name: "afk-eval-1" }, pod({ "afk.dev-squad.com/task": "eval" }, "afk-cell-fixture-do"))).toEqual({ kind: "eval", class: "do" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.builds, name: "build-1" }, pod({}))).toEqual({ kind: "build", class: "none" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.delivery, name: "d-1" }, null)).toEqual({ kind: "delivery", class: null });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: "fixture-shop-stg", name: "web-1" }, pod({}, "afk-cell-fixture-standing"))).toEqual({ kind: "environment", class: "standing" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: spaces.workloads, name: "postgres-1" }, null)).toEqual({ kind: "environment", class: null });
  });

  it("is other, never a guess, outside what afk's labels and namespaces say, with Kubernetes' own class kept and any other class unnamed", () => {
    expect(preemptorOf(cfg, clients, spaces.sessions, {}, null)).toEqual({ kind: "other", class: null });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: "kube-system", name: "coredns-1" }, pod({}, "system-cluster-critical"))).toEqual({ kind: "other", class: "system-cluster-critical" });
    expect(preemptorOf(cfg, clients, spaces.sessions, { namespace: "acme-tools", name: "x" }, pod({}, "acme-high"))).toEqual({ kind: "other", class: "other" });
  });
});
