import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "./store/bound/products";
import { recordOomKill, resourceUseOf } from "./store/bound/resource-use";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { cleanSamples, recordRunnerUsage, resourceRollupClock, rollUp, ROLLUP_MS } from "./resource-sweep";
import { forgetPressure } from "./cells/pressure";
import { forgetDisks } from "./cells/disk-full";
import { listSessionEvents } from "./store/bound/sessions";
import { sessionUse } from "./cells/cluster";

const moves = vi.hoisted(() => ({ pressured: [] as [string, string][], disk: [] as [string, string][] }));
vi.mock("./cells/sessions", async (orig) => ({
  ...(await orig<typeof import("./cells/sessions")>()),
  movePressured: async (sessionId: string, words: string) => {
    moves.pressured.push([sessionId, words]);
    return true;
  },
  moveDiskFull: async (sessionId: string, words: string) => {
    moves.disk.push([sessionId, words]);
    return true;
  },
}));

describe("cleanSamples", () => {
  it("drops anything that is not a sample", () => {
    const good = { at: "2026-10-11T12:00:00.000Z", intervalS: 10, cpuS: 1, rssBytes: 2 };
    expect(cleanSamples([good, null, { ...good, at: "nope" }, { ...good, cpuS: -1 }, { ...good, rssBytes: "2" }])).toEqual([good]);
  });

  it("keeps a sample's CPU waits, and leaves out one that is not a number of seconds rather than reading it as none (AFK-5531)", () => {
    const good = { at: "2026-10-11T12:00:00.000Z", intervalS: 10, cpuS: 1, rssBytes: 2 };
    expect(cleanSamples([{ ...good, throttledS: 0.5, cpuSomeS: 1, cpuFullS: 0 }])).toEqual([{ ...good, throttledS: 0.5, cpuSomeS: 1, cpuFullS: 0 }]);
    expect(cleanSamples([{ ...good, throttledS: -1, cpuSomeS: "1", cpuFullS: null }])).toEqual([good]);
  });

  it("keeps a sample's working set and unreclaimable memory, and leaves out one that is not a number of bytes (AFK-11422)", () => {
    const good = { at: "2026-10-11T12:00:00.000Z", intervalS: 10, cpuS: 1, rssBytes: 2, cgroupBytes: 9 };
    expect(cleanSamples([{ ...good, workingSetBytes: 7, unreclaimableBytes: 3 }])).toEqual([{ ...good, workingSetBytes: 7, unreclaimableBytes: 3 }]);
    expect(cleanSamples([{ ...good, workingSetBytes: "7", unreclaimableBytes: -3 }])).toEqual([good]);
  });
});

describe("a cell session's pod on the record (AFK-1291)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps a report's pod peaks on its runner life, beside an OOM kill its cell reported", async () => {
    const product = await createProduct("Pod peaks");
    const todo = await createTodo(product.id, "Run in a cell", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do it", "do");
    const run = "run-pod-1";
    const at = new Date().toISOString();
    await recordRunnerUsage(session.id, { run, cliSessionId: null, samples: [{ at, intervalS: 10, cpuS: 1, rssBytes: 100 }], peaks: { sessionBytes: 3e9, sidecars: { "svc-db": null } } });
    await recordOomKill(session.id, { container: "svc-db", at, limitBytes: 805306368, exitCode: 137 });
    expect(await resourceUseOf(run, "session")).toMatchObject({ cgroupPeakBytes: 3e9, sidecarPeaks: { "svc-db": null }, oomKills: [{ container: "svc-db", at }] });
  });

  it("stores each sample's CPU waits and sums them into the life's summary, null where a runner read none (AFK-5531)", async () => {
    const product = await createProduct("CPU waits");
    const todo = await createTodo(product.id, "Wait for a core", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do it", "do");
    const t0 = Date.now() - 60 * 60_000;
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    await recordRunnerUsage(session.id, {
      run: "run-waits-cell",
      cliSessionId: null,
      samples: [
        { at: at(10), intervalS: 10, cpuS: 1, rssBytes: 100, throttledS: 2, cpuSomeS: 3, cpuFullS: 1 },
        { at: at(20), intervalS: 10, cpuS: 1, rssBytes: 100, throttledS: 0.5, cpuSomeS: 1, cpuFullS: 0 },
      ],
    });
    // A Mac's runner, or one from before: no waits at all.
    await recordRunnerUsage(session.id, { run: "run-waits-mac", cliSessionId: null, samples: [{ at: at(10), intervalS: 10, cpuS: 1, rssBytes: 100 }] });
    await rollUp(t0 + 60 * 60_000);
    expect(await resourceUseOf("run-waits-cell", "session")).toMatchObject({ liveS: 20, throttledS: 2.5, cpuSomeS: 4, cpuFullS: 1 });
    expect(await resourceUseOf("run-waits-mac", "session")).toMatchObject({ throttledS: null, cpuSomeS: null, cpuFullS: null });
  });

  it("runs the rollup on every server", () => {
    expect(resourceRollupClock).toMatchObject({ everyMs: ROLLUP_MS });
    expect(resourceRollupClock.on ?? "both").toBe("both");
  });
});

describe("a session stalled for memory, from its runner's reports (AFK-3602)", () => {
  afterEach(() => {
    vi.useRealTimers();
    forgetPressure();
    moves.pressured.length = 0;
  });

  const report = async (session: string, minute: number, fullAvg60: number | null) => {
    vi.setSystemTime(Date.parse("2026-11-13T10:00:00.000Z") + minute * 60_000);
    const at = new Date().toISOString();
    await recordRunnerUsage(session, { run: `run-${session}`, cliSessionId: null, samples: [{ at, intervalS: 10, cpuS: 1, rssBytes: 100 }], ...(fullAvg60 === null ? {} : { memoryPressure: { fullAvg10: fullAvg60, fullAvg60 } }) });
  };

  it("moves a session whose full pressure stays high for ten minutes, once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const product = await createProduct("Stalled");
    const todo = await createTodo(product.id, "Stall", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do it", "do");
    for (let m = 0; m < 10; m++) await report(session.id, m, 78);
    expect(moves.pressured).toEqual([]);
    await report(session.id, 10, 78);
    expect(moves.pressured).toEqual([[session.id, "full at 78% for 10 min"]]);
    await report(session.id, 11, 78);
    expect(moves.pressured).toHaveLength(1);
  });

  it("leaves a session whose pressure clears before then, and one whose runner reads none", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const product = await createProduct("Briefly");
    const todo = await createTodo(product.id, "Slow a while", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do it", "do");
    for (let m = 0; m < 8; m++) await report(session.id, m, 90);
    await report(session.id, 8, 12);
    for (let m = 9; m < 15; m++) await report(session.id, m, 90);
    // A Mac's runner, or one from before: no pressure at all.
    for (let m = 0; m < 15; m++) await report("mac-session", m, null);
    expect(moves.pressured).toEqual([]);
  });
});

describe("a session's own disk, from its runner's reports (AFK-9717)", () => {
  afterEach(() => {
    forgetDisks();
    moves.disk.length = 0;
  });

  const GiB = 1024 ** 3;
  const report = (session: string, freeGiB: number, parts?: Record<string, { bytes: number; files: number }>) =>
    recordRunnerUsage(session, {
      run: `run-${session}`,
      cliSessionId: null,
      samples: [{ at: new Date().toISOString(), intervalS: 10, cpuS: 1, rssBytes: 100 }],
      disk: { sizeBytes: 16 * GiB, freeBytes: freeGiB * GiB, files: 1_048_576, freeFiles: 1_000_000, ...(parts ? { parts } : {}) },
    });

  it("moves a session whose disk is full where its /tmp frees enough, recording the filling, and reads a runner's report without a disk as before", async () => {
    const product = await createProduct("Full disk");
    const todo = await createTodo(product.id, "Fill it", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do it", "do");
    await report(session.id, 8);
    await report(session.id, 0.1, { tmp: { bytes: 9 * GiB, files: 100 } });
    expect(moves.disk).toEqual([[session.id, "it held /tmp 9.0 GiB"]]);
    const filling = (await listSessionEvents(session.id)).find((e) => e.type === "disk_filling");
    expect(filling?.payload).toMatchObject({ level: "full", moved: true, told: { kind: "disk", session: session.id, level: "full" } });
    // A report from before carries no disk: nothing changes.
    await recordRunnerUsage(session.id, { run: "old", cliSessionId: null, samples: [] });
    expect(moves.disk).toHaveLength(1);
  });
});

describe("what a session holds now, which it grows by (AFK-2628)", () => {
  it("reads its working set where a sample has it, its cgroup where it hasn't (AFK-11422)", async () => {
    const at = new Date().toISOString();
    const sample = { at, intervalS: 10, cpuS: 1, rssBytes: 100, cgroupBytes: 9e9 };
    await recordRunnerUsage("grows-ws", { run: "run-grows-ws", cliSessionId: null, samples: [{ ...sample, workingSetBytes: 8e9, unreclaimableBytes: 3e9 }] });
    await recordRunnerUsage("grows-old", { run: "run-grows-old", cliSessionId: null, samples: [sample] });
    expect([sessionUse("grows-ws"), sessionUse("grows-old")]).toEqual([8e9, 9e9]);
  });
});
