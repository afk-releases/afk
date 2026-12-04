import { afterEach, describe, expect, it, vi } from "vitest";
import { agentLimitOf, agentPodOf, agentPodReported, agentRestartsGroupKey, agentRestartsReadings, forgetAgentPods, readAgentPod } from "./agent-restarts";
import type { Cell, CellAgentPod } from "./types";

const T0 = Date.parse("2026-11-05T16:17:00.000Z");
const MIN = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
/** The group's last reading, as the alert store holds it. */
const never = () => false;
const was = () => true;

const cell = (id: string): Cell => ({
  id,
  name: `Cell ${id}`,
  provider: null,
  cluster: null,
  poolType: null,
  sessionBudget: 1,
  chartVersion: null,
  agentVersion: null,
  architectures: [],
  environments: null,
  registryDisk: null,
  kind: "hosted",
  pause: null,
  joinedAt: at(T0 - 600 * MIN),
  lastSeenAt: at(T0),
  forgottenAt: null,
});

/** A record whose instance before this one started `prevAgo` before T0 and was OOM-killed a minute later. */
const record = (restarts: number | null, prevAgo: number | null, pod = "afk-cell-agent-7c9f-x2"): CellAgentPod => ({
  pod,
  startedAt: at(T0),
  restarts,
  lastEnd: prevAgo === null ? null : { reason: "OOMKilled", exitCode: 137, startedAt: at(T0 - prevAgo), finishedAt: at(T0 - prevAgo + MIN) },
  limitBytes: 2 ** 30,
});

afterEach(() => forgetAgentPods());

describe("a cell's agent restarts, read for the alert poll (AFK-5351)", () => {
  it("reads bad at two restarts within 30 minutes, saying why, and ok at one", () => {
    // Dev Squad's agent on 5 Nov 2026: OOM-killed again as afk's checks started.
    agentPodReported("c1", record(2, 3 * MIN), T0);
    agentPodReported("c2", record(1, 3 * MIN), T0);
    const [loop, once] = agentRestartsReadings([cell("c1"), cell("c2")], never, T0);
    expect(loop).toMatchObject({
      groupKey: agentRestartsGroupKey("c1"),
      label: "Cell c1's agent restarted 2 times; its last end OOMKilled, exit 137 at 16:15 UTC; limit 1024 MiB",
      bad: true,
      details: { restarts: 2, limit: "1024 MiB", lastEnd: { reason: "OOMKilled", exitCode: 137 }, startsHeard: [at(T0)] },
    });
    expect(String(loop.details?.runbook)).toMatch(/cells\/<cell>\/values\.yaml.*<cell>-cell-fence/);
    // Beside it, the way out where the loop began at a hub install and falls in release builds (AFK-12618).
    expect(String(loop.details?.runbook)).toMatch(/began at a `hub` install that moved the afk-cell chart.*release build.*`hub` rollback to the release before.*Runbook.*user's yes/);
    expect(String(loop.details?.runbook)).toMatch(/`agent-log`.*`\(previous\)`/);
    // The limit is a chart value a cell's own values can raise (AFK-8994), as the runbook says since AFK-12618.
    expect(String(loop.details?.runbook)).toMatch(/`agent\.memory\.limit` value/);
    expect(String(loop.details?.runbook)).not.toMatch(/not a value/);
    expect(once).toMatchObject({ groupKey: agentRestartsGroupKey("c2"), bad: false });
  });

  it("reads ok once the instance before this one started past the window, and for a fresh pod after a fence", () => {
    agentPodReported("old", record(5, 31 * MIN), T0);
    // A fence delivery or a self-upgrade made a new pod: its count starts at 0.
    agentPodReported("fresh", record(0, null, "afk-cell-agent-8d1e-q4"), T0);
    expect(agentRestartsReadings([cell("old"), cell("fresh")], never, T0).map((r) => r.bad)).toEqual([false, false]);
  });

  it("holds a group bad while a start sits in its window, with one restart left or a fresh pod, and ok once 30 minutes are quiet (AFK-12621)", () => {
    // Kills 10 and 3 minutes before T0: two in the window, so bad.
    agentPodReported("c1", { ...record(2, 10 * MIN), startedAt: at(T0 - 3 * MIN) }, T0);
    expect(agentRestartsReadings([cell("c1")], never, T0)[0].bad).toBe(true);
    // 21 minutes on, the instance before has left the window and one restart remains in it.
    expect(agentRestartsReadings([cell("c1")], never, T0 + 21 * MIN)[0].bad).toBe(false);
    const held = agentRestartsReadings([cell("c1")], was, T0 + 21 * MIN)[0];
    expect(held).toMatchObject({ bad: true, label: "Cell c1's agent started again at 16:14 UTC, within 30 minutes of its last loop of restarts" });
    expect(String(held.details?.runbook)).toMatch(/no start of the agent, in any pod, has fallen in the last 30 minutes/);
    // 30 minutes after the newest start, nothing sits in the window.
    expect(agentRestartsReadings([cell("c1")], was, T0 + 27 * MIN + 1)[0].bad).toBe(false);
  });

  it("holds a bad group bad across a pod replaced mid-loop, even by a hub that forgot what it heard (AFK-12621)", () => {
    // An eviction or a delivery replaced the pod a minute after T0: its count starts at 0.
    forgetAgentPods();
    agentPodReported("c1", { ...record(0, null, "afk-cell-agent-8d1e-q4"), startedAt: at(T0 + MIN) }, T0 + MIN);
    expect(agentRestartsReadings([cell("c1")], never, T0 + 10 * MIN)[0].bad).toBe(false);
    expect(agentRestartsReadings([cell("c1")], was, T0 + 10 * MIN)[0].bad).toBe(true);
    // Its next hello keeps the record fresh past the window.
    agentPodReported("c1", { ...record(0, null, "afk-cell-agent-8d1e-q4"), startedAt: at(T0 + MIN) }, T0 + 20 * MIN);
    expect(agentRestartsReadings([cell("c1")], was, T0 + 31 * MIN)[0].bad).toBe(true);
    expect(agentRestartsReadings([cell("c1")], was, T0 + 31 * MIN + 1)[0].bad).toBe(false);
  });

  it("judges from the pod record alone, so one hello after a hub restart reads the loop again", () => {
    agentPodReported("c1", record(4, 2 * MIN), T0);
    forgetAgentPods();
    expect(agentRestartsReadings([cell("c1")], never, T0)).toEqual([]);
    agentPodReported("c1", record(4, 2 * MIN), T0);
    expect(agentRestartsReadings([cell("c1")], never, T0)[0].bad).toBe(true);
  });

  it("says nothing where the agent couldn't read its pod, or last said hello past the window", () => {
    agentPodReported("unread", record(null, null), T0);
    agentPodReported("quiet", record(3, 2 * MIN), T0 - 31 * MIN);
    expect(agentRestartsReadings([cell("unread"), cell("quiet")], never, T0)).toEqual([]);
  });

  it("keeps each start it heard for the details, once", () => {
    agentPodReported("c1", { ...record(1, 5 * MIN), startedAt: at(T0 - 2 * MIN) }, T0 - 2 * MIN);
    agentPodReported("c1", record(2, 2 * MIN), T0);
    agentPodReported("c1", record(2, 2 * MIN), T0);
    expect(agentRestartsReadings([cell("c1")], never, T0)[0].details?.startsHeard).toEqual([at(T0 - 2 * MIN), at(T0)]);
  });

  it("reads a hello's record field by field, and none without a pod's name and a start", () => {
    expect(readAgentPod({ pod: "afk-cell-agent-x", startedAt: at(T0), restarts: 3, lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: at(T0), finishedAt: "never", extra: 1 }, limitBytes: 2 ** 30, spec: {} })).toEqual({
      pod: "afk-cell-agent-x",
      startedAt: at(T0),
      restarts: 3,
      lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: at(T0), finishedAt: null },
      limitBytes: 2 ** 30,
    });
    expect(readAgentPod({ pod: "Not A Pod", startedAt: at(T0) })).toBeUndefined();
    expect(readAgentPod({ pod: "afk-cell-agent-x" })).toBeUndefined();
    expect(readAgentPod({ pod: "afk-cell-agent-x", startedAt: at(T0), restarts: -1 })).toMatchObject({ restarts: null, lastEnd: null, limitBytes: null });
  });

  it("reads the agent's per-minute peaks, dropping any it can't, and none from an agent that says none (AFK-12618)", () => {
    const peaks = [{ at: at(T0), bytes: 5 }, { at: "never", bytes: 6 }, { at: at(T0 + MIN), bytes: -1 }, { at: at(T0 + 2 * MIN), bytes: 7, extra: 1 }, "x"];
    expect(readAgentPod({ pod: "afk-cell-agent-x", startedAt: at(T0), peaks })?.peaks).toEqual([{ at: at(T0), bytes: 5 }, { at: at(T0 + 2 * MIN), bytes: 7 }]);
    expect(readAgentPod({ pod: "afk-cell-agent-x", startedAt: at(T0) })).not.toHaveProperty("peaks");
    expect(readAgentPod({ pod: "afk-cell-agent-x", startedAt: at(T0), peaks: "lots" })).not.toHaveProperty("peaks");
  });

  it("gives a cell's agent's pod and limit as its last hello said them, and no limit once that hello is past the window (AFK-12618)", () => {
    forgetAgentPods();
    agentPodReported("c7", { ...record(0, 10 * MIN), limitBytes: 2 ** 30 }, T0);
    expect(agentPodOf("c7")).toMatchObject({ at: T0, record: { limitBytes: 2 ** 30 } });
    expect(agentLimitOf("c7", T0 + 29 * MIN)).toBe(2 ** 30);
    expect(agentLimitOf("c7", T0 + 31 * MIN)).toBeNull();
    expect(agentLimitOf("c8", T0)).toBeNull();
    expect(agentPodOf("c8")).toBeNull();
  });
  it("keeps one record for the hello route and the poll's clock, each with its own copy of the module", async () => {
    vi.resetModules();
    const route = await import("./agent-restarts");
    route.agentPodReported("c9", record(2, 10 * MIN), T0);
    vi.resetModules();
    const clock = await import("./agent-restarts");
    expect(clock).not.toBe(route);
    expect(clock.agentRestartsReadings([cell("c9")], never, T0)).toMatchObject([{ groupKey: agentRestartsGroupKey("c9"), bad: true }]);
  });
});
