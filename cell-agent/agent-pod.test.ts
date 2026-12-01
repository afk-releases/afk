import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import { agentPodOf, OWN_MEMORY_MINUTES, OwnMemory, workingSetOf } from "./agent.mts";
import { pooledAgent } from "./pooled-cell.fixture.ts";

const STARTED = Date.parse("2026-11-05T16:15:40.000Z");

describe("the agent reads its own pod for the hub's restart alert (AFK-5351)", () => {
  it("reads its container's restarts, the instance before's end and its memory limit", () => {
    // Dev Squad's agent pod as kubectl read it on 5 Nov 2026.
    const pod = {
      metadata: { name: "afk-cell-agent-7c9f-x2" },
      spec: { containers: [{ name: "agent", resources: { limits: { memory: "1Gi" } } }] },
      status: {
        containerStatuses: [
          { name: "agent", restartCount: 4, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, startedAt: "2026-11-05T16:14:02Z", finishedAt: "2026-11-05T16:15:21Z" } } },
        ],
      },
    };
    expect(agentPodOf(pod, "afk-cell-agent-7c9f-x2", STARTED)).toEqual({
      pod: "afk-cell-agent-7c9f-x2",
      startedAt: "2026-11-05T16:15:40.000Z",
      restarts: 4,
      lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: "2026-11-05T16:14:02Z", finishedAt: "2026-11-05T16:15:21Z" },
      limitBytes: 2 ** 30,
    });
    // A fresh pod: never restarted, no end before, no limit set.
    expect(agentPodOf({ spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 0, lastState: {} }] } }, "p", STARTED)).toMatchObject({ restarts: 0, lastEnd: null, limitBytes: null });
  });

  it("says its hello's pod from its own name, and only its name and start where it can't read it", async () => {
    const agent = pooledAgent();
    const asked: string[] = [];
    const get = agent.kube.get.bind(agent.kube);
    agent.kube.get = async (p) => {
      asked.push(p);
      return get(p);
    };
    expect(await agent.ownPod()).toEqual({ pod: hostname(), startedAt: new Date(agent.startedAt).toISOString(), restarts: null, lastEnd: null, limitBytes: null, peaks: [] });
    expect(asked).toContain(`/api/v1/namespaces/${agent.cfg.namespace}/pods/${encodeURIComponent(hostname())}`);
    agent.kube.get = async () => ({ spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 2 }] } });
    expect((await agent.ownPod()).restarts).toBe(2);
    // Its own memory's peaks ride on the hello, read or not (AFK-12618).
    agent.ownMemory.note(300 * 2 ** 20, Date.parse("2026-12-01T08:00:10.000Z"));
    expect((await agent.ownPod()).peaks).toEqual([{ at: "2026-12-01T08:00:00.000Z", bytes: 300 * 2 ** 20 }]);
    agent.kube.get = async () => {
      throw new Error("forbidden");
    };
    expect((await agent.ownPod()).peaks).toEqual([{ at: "2026-12-01T08:00:00.000Z", bytes: 300 * 2 ** 20 }]);
  });
});

describe("the agent's own memory, read from its cgroup for a staging build's peak (AFK-12618)", () => {
  it("reads its working set as memory.current less its inactive file pages, and nothing it can't read", () => {
    expect(workingSetOf("1073741824\n", "anon 600000000\nfile 400000000\ninactive_file 300000000\nactive_file 100000000\n")).toBe(1073741824 - 300000000);
    expect(workingSetOf("100\n", "inactive_file 300\n")).toBe(0);
    expect(workingSetOf("max\n", "inactive_file 3\n")).toBeNull();
    expect(workingSetOf("100\n", "anon 3\n")).toBeNull();
  });

  it("keeps each minute's highest reading, oldest first, for its newest minutes alone", () => {
    const m = new OwnMemory(() => null);
    const t = Date.parse("2026-12-01T08:00:00.000Z");
    m.note(200, t + 1_000);
    m.note(500, t + 30_000);
    m.note(100, t + 59_000);
    m.note(50, t + 61_000);
    expect(m.peaks()).toEqual([
      { at: "2026-12-01T08:00:00.000Z", bytes: 500 },
      { at: "2026-12-01T08:01:00.000Z", bytes: 50 },
    ]);
    m.note(70, t + OWN_MEMORY_MINUTES * 60_000);
    expect(m.peaks().map((p) => p.at)).toEqual(["2026-12-01T08:01:00.000Z", new Date(t + OWN_MEMORY_MINUTES * 60_000).toISOString()]);
  });

  it("samples by its reader, and keeps nothing where its cgroup can't be read", () => {
    const t = Date.parse("2026-12-01T08:00:00.000Z");
    const read = [900, null];
    const m = new OwnMemory(() => {
      const v = read.shift();
      if (v === undefined) throw new Error("ENOENT");
      return v;
    });
    m.sample(t);
    m.sample(t + 2_000);
    m.sample(t + 4_000);
    expect(m.peaks()).toEqual([{ at: "2026-12-01T08:00:00.000Z", bytes: 900 }]);
    const none = new OwnMemory(() => {
      throw new Error("ENOENT");
    });
    none.sample(t);
    expect(none.peaks()).toEqual([]);
  });
});
