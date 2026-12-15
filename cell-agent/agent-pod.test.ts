import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import { agentPodOf, OWN_MEMORY_MINUTES, OwnMemory, ownBytesOf, ownMemoryWords } from "./agent.mts";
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
  it("reads what it holds less its file pages but shmem, and nothing it can't read (AFK-14216)", () => {
    const MiB = 2 ** 20;
    // At rest, then after making a kept copy's image: the copy's 400 MiB read twice sits on the active list, and its own memory doesn't move.
    const rest = ownBytesOf(`${400 * MiB}\n`, `anon ${150 * MiB}\nfile ${200 * MiB}\nshmem ${MiB}\ninactive_file ${180 * MiB}\nactive_file ${20 * MiB}\n`);
    const made = ownBytesOf(`${800 * MiB}\n`, `anon ${150 * MiB}\nfile ${600 * MiB}\nshmem ${MiB}\ninactive_file ${180 * MiB}\nactive_file ${420 * MiB}\n`);
    expect(rest).toBe(201 * MiB);
    expect(made).toBe(rest);
    // A push that gathers a tar in memory, as ccf4b9db6's did (AFK-12615): its anon rise is its own.
    expect(ownBytesOf(`${900 * MiB}\n`, `anon ${650 * MiB}\nfile ${200 * MiB}\nshmem ${MiB}\ninactive_file ${180 * MiB}\nactive_file ${20 * MiB}\n`)! - rest!).toBe(500 * MiB);
    // shmem is file pages nothing takes back, so it stays.
    expect(ownBytesOf("1000\n", "file 600\nshmem 400\n")).toBe(800);
    expect(ownBytesOf("100\n", "file 300\nshmem 0\n")).toBe(0);
    expect(ownBytesOf("max\n", "file 3\nshmem 0\n")).toBeNull();
    expect(ownBytesOf("100\n", "anon 3\nshmem 0\n")).toBeNull();
    expect(ownBytesOf("100\n", "anon 3\nfile 3\n")).toBeNull();
  });

  it("says its own memory beside the file pages it leaves out, for its log (AFK-14216)", () => {
    const MiB = 2 ** 20;
    expect(ownMemoryWords(`${800 * MiB}\n`, `anon ${150 * MiB}\nfile ${600 * MiB}\nshmem ${MiB}\ninactive_file ${180 * MiB}\nactive_file ${420 * MiB}\n`)).toBe(
      "its own memory 201 MiB (anon 150 MiB), beside 420 MiB of active and 180 MiB of inactive file pages it leaves out",
    );
    expect(ownMemoryWords("max\n", "file 3\nshmem 0\n")).toBeNull();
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
