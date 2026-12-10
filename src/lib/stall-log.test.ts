import { describe, expect, it } from "vitest";
import { holderOf, noteStall, profileAfter, stallGate, stallLogGate, stallLine, stallMeter, stallTellMs, stallThresholdMs, takeStalls } from "./stall-log";

describe("stallGate", () => {
  it("writes nothing for a window under the threshold", () => {
    const gate = stallGate(500);
    expect(gate({ maxMs: 499, p99Ms: 40 }, 0)).toBeNull();
  });

  it("writes the first stall, counts the rest of the minute, and says so on the next line", () => {
    const gate = stallGate(500, 60_000);
    expect(gate({ maxMs: 2_000, p99Ms: 2_000 }, 0)).toEqual({ maxMs: 2_000, p99Ms: 2_000, suppressed: 0, worstSuppressedMs: 0 });
    expect(gate({ maxMs: 800, p99Ms: 800 }, 1_000)).toBeNull();
    expect(gate({ maxMs: 3_000, p99Ms: 3_000 }, 2_000)).toBeNull();
    expect(gate({ maxMs: 10, p99Ms: 10 }, 3_000)).toBeNull();
    expect(gate({ maxMs: 600, p99Ms: 500 }, 60_000)).toEqual({ maxMs: 600, p99Ms: 500, suppressed: 2, worstSuppressedMs: 3_000 });
    expect(gate({ maxMs: 600, p99Ms: 500 }, 121_000)).toEqual({ maxMs: 600, p99Ms: 500, suppressed: 0, worstSuppressedMs: 0 });
  });

  // AFK-6912: the windows held back carry what collections took of them into the next line.
  it("sums the held-back windows' holds and collections for the next line", () => {
    const gate = stallGate(500, 60_000);
    gate({ maxMs: 2_000, p99Ms: 2_000, gc: { ms: 10, byKind: { minor: 10 } } }, 0);
    gate({ maxMs: 2_500, p99Ms: 2_500, gc: { ms: 2_100, byKind: { major: 2_100 } } }, 10_000);
    gate({ maxMs: 2_400, p99Ms: 2_400, gc: { ms: 40, byKind: { minor: 40 } } }, 20_000);
    const r = gate({ maxMs: 600, p99Ms: 500, gc: { ms: 0, byKind: {} } }, 60_000)!;
    expect(r).toMatchObject({ suppressed: 2, worstSuppressedMs: 2_500, suppressedHeldMs: 4_900, suppressedGcMs: 2_140 });
    expect(stallLine(new Date(0), r, { role: "leader", live: 1, midTurn: 0, load: [1, 1, 1], freeMb: 1, rssMb: 1, heapMb: 1 })).toContain(
      " gc=0ms role=leader",
    );
    expect(stallLine(new Date(0), r, { role: "leader", live: 1, midTurn: 0, load: [1, 1, 1], freeMb: 1, rssMb: 1, heapMb: 1 }).endsWith(
      " (+2 since last, worst 2500ms, gc 2140ms of 4900ms held)",
    )).toBe(true);
  });
});

// AFK-13609: a takeover's 6.6 s hold, held by the await sweep, came 20 s after the standby's boot had written a line, and left none.
describe("a long stall, past AFK_STALL_TELL_MS", () => {
  it("writes its line whatever the minute before wrote, with what that minute held back", () => {
    const gate = stallGate(500, 60_000, 5_000);
    expect(gate({ maxMs: 954, p99Ms: 954 }, 0)).not.toBeNull();
    expect(gate({ maxMs: 900, p99Ms: 900 }, 10_000)).toBeNull();
    const r = gate({ maxMs: 6_635, p99Ms: 6_635, held: "await sweep", inFlight: ["git of record"] } as Parameters<typeof gate>[0], 20_000)!;
    expect(r).toMatchObject({ maxMs: 6_635, suppressed: 1, worstSuppressedMs: 900 });
    const line = stallLine(new Date(0), r, { role: "leader", live: 0, midTurn: 0, load: [1, 1, 1], freeMb: 1, rssMb: 1, heapMb: 1 });
    expect(line).toContain(' max=6635ms p99=6635ms held="await sweep" inflight="git of record" role=leader');
    // The line it wrote starts the minute again, so a short stall straight after is held back.
    expect(gate({ maxMs: 700, p99Ms: 700 }, 21_000)).toBeNull();
  });

  it("writes so from the process's own thresholds", () => {
    const gate = stallLogGate({ AFK_STALL_MS: "500", AFK_STALL_TELL_MS: "5000" });
    expect(gate({ maxMs: 954, p99Ms: 954 }, 0)).not.toBeNull();
    expect(gate({ maxMs: 4_999, p99Ms: 4_999 }, 1_000)).toBeNull();
    expect(gate({ maxMs: 5_000, p99Ms: 5_000 }, 2_000)).toMatchObject({ maxMs: 5_000, suppressed: 1, worstSuppressedMs: 4_999 });
  });

  it("is profiled whoever held it, as a short one is only where no clock did", () => {
    const opened: { ms: number; role: string }[] = [];
    const profile = (h: { ms: number; role: string }) => opened.push({ ms: h.ms, role: h.role });
    const hold = { endedAt: 0, gcMs: 0, role: "leader" };
    expect(profileAfter({ ...hold, ms: 2_100, held: "none" }, 5_000, profile)).toBe(true);
    expect(profileAfter({ ...hold, ms: 4_999, held: "await sweep" }, 5_000, profile)).toBe(false);
    expect(profileAfter({ ...hold, ms: 6_635, held: "await sweep" }, 5_000, profile)).toBe(true);
    expect(opened).toEqual([
      { ms: 2_100, role: "leader" },
      { ms: 6_635, role: "leader" },
    ]);
  });
});

describe("stallLine", () => {
  const context = { role: "dev", live: 3, midTurn: 1, load: [12.34, 8, 6.5], freeMb: 512, rssMb: 410, heapMb: 220 };

  it("carries the timestamp, the delays and the context", () => {
    const line = stallLine(new Date("2026-10-21T10:00:00.000Z"), { maxMs: 2001.6, p99Ms: 1999.2, suppressed: 0, worstSuppressedMs: 0 }, context);
    expect(line).toBe(
      "2026-10-21T10:00:00.000Z max=2002ms p99=1999ms role=dev live=3 midTurn=1 load=12.3/8.0/6.5 free=512MB rss=410MB heap=220MB",
    );
  });

  it("says who held the thread apart from the ticks only in flight", () => {
    const line = stallLine(new Date(0), { maxMs: 600, p99Ms: 500, suppressed: 0, worstSuppressedMs: 0, held: "none", inFlight: ["SIEM export", "park sweep"] }, context);
    expect(line).toContain(' max=600ms p99=500ms held="none" inflight="SIEM export, park sweep" role=dev');
  });

  it("says what the container waited on across it, where its cgroup was read (AFK-13609)", () => {
    const pressure = { throttledMs: 0, cpuMs: 120.4, ioMs: 6_104, memoryMs: null, nodeCpuMs: null };
    const line = stallLine(new Date(0), { maxMs: 6_635, p99Ms: 6_635, suppressed: 0, worstSuppressedMs: 0, gc: { ms: 5, byKind: { minor: 5 } }, pressure }, context);
    expect(line).toContain(" gc=5ms(minor 5) waited=throttled 0ms, cpu 120ms, io 6104ms role=dev");
    expect(stallLine(new Date(0), { maxMs: 600, p99Ms: 500, suppressed: 0, worstSuppressedMs: 0, pressure: { throttledMs: null, cpuMs: null, ioMs: null, memoryMs: null, nodeCpuMs: null } }, context)).not.toContain("waited");
  });

  it("says what the container spent across it, where its /proc read (AFK-13692)", () => {
    const cpu = "over 7 s the container spent 2.41 cores: git upload-pack by POST /git/[...path] 1.80, main thread 0.31";
    const line = stallLine(new Date(0), { maxMs: 1_093, p99Ms: 900, suppressed: 0, worstSuppressedMs: 0, held: "none", inFlight: [] }, { ...context, cpu });
    expect(line).toContain(` inflight="" cpu=${JSON.stringify(cpu)} role=dev`);
    expect(stallLine(new Date(0), { maxMs: 600, p99Ms: 500, suppressed: 0, worstSuppressedMs: 0 }, { ...context, cpu: null })).not.toContain("cpu=");
  });

  it("says what the minute before held back", () => {
    const line = stallLine(new Date(0), { maxMs: 600, p99Ms: 500, suppressed: 4, worstSuppressedMs: 3000 }, context);
    expect(line.endsWith(" (+4 since last, worst 3000ms)")).toBe(true);
  });
});

describe("stallThresholdMs", () => {
  it("is 500ms unless AFK_STALL_MS says otherwise", () => {
    expect(stallThresholdMs({})).toBe(500);
    expect(stallThresholdMs({ AFK_STALL_MS: "250" })).toBe(250);
    expect(stallThresholdMs({ AFK_STALL_MS: "nonsense" })).toBe(500);
  });
});

describe("stallMeter", () => {
  // AFK-2295, done-when 3: the order that lost a hold. A reset of the
  // histogram forgot a hold it hadn't yet ticked through, whenever the
  // window's read ran first after it. The meter's read is a beat itself.
  it("reports a hold whose window read runs before the next beat, within a second of its length", () => {
    const m = stallMeter(0, 20);
    m.beat(20);
    m.beat(40);
    // The thread is held from 40 ms to 2,040 ms; the read runs first after it.
    const w = m.read(2_040);
    expect(w.maxMs).toBeGreaterThan(2_000 - 1_000);
    expect(w.maxMs).toBeLessThanOrEqual(2_000);
    expect(w.endedAt).toBe(2_040);
  });

  it("reports a hold the beat ran first after, and counts it in that window alone", () => {
    const m = stallMeter(0, 20);
    m.beat(20);
    m.beat(20_040);
    expect(m.read(20_045).maxMs).toBe(20_000);
    expect(m.read(21_045).maxMs).toBe(980);
    m.beat(21_065);
    expect(m.read(21_070).maxMs).toBe(0);
  });

  it("counts a hold that straddles a read in the window it ended in", () => {
    const m = stallMeter(0, 20);
    m.read(1_000);
    // Held from 1,000 ms to 7,000 ms: no beat and no read ran inside it.
    expect(m.read(7_000).maxMs).toBe(5_980);
    expect(m.read(8_000).maxMs).toBe(980);
  });
});

describe("noteStall", () => {
  const opts = { thresholdMs: 500, tellMs: 5_000, version: "tier-aaaa", started: 0 };

  it("tallies by hour, install and process, and keeps a long stall by its holder", () => {
    takeStalls();
    const at = Date.parse("2026-10-24T00:46:10.000Z");
    const asked: [number, number][] = [];
    const holder = (from: number, to: number) => (asked.push([from, to]), "session scratch sweep");
    noteStall({ ms: 400, endedAt: at, role: "dev", gcMs: 300 }, { ...opts, holder });
    noteStall({ ms: 1_500, endedAt: at, role: "dev", gcMs: 1_200 }, { ...opts, holder });
    noteStall({ ms: 14_500, endedAt: at + 1_000, role: "dev", gcMs: 90 }, { ...opts, holder });
    noteStall({ ms: 700, endedAt: at, role: "standby" }, { ...opts, holder });
    const { tallies, long } = takeStalls();
    expect(tallies.map((t) => [t.hour, t.role, t.stalls, t.longestMs, t.heldMs, t.gcMs])).toEqual([
      ["2026-10-24T00:00:00.000Z", "dev", 2, 14_500, 16_000, 1_290],
      ["2026-10-24T00:00:00.000Z", "standby", 1, 700, 700, null],
    ]);
    expect(asked).toEqual([[at + 1_000 - 14_500, at + 1_000]]);
    expect(long).toEqual([{ holder: "session scratch sweep", at: "2026-10-24T00:46:11.000Z", ms: 14_500, gcMs: 90, version: "tier-aaaa", role: "dev" }]);
    expect(takeStalls()).toEqual({ tallies: [], long: [] });
  });

  it("names one clock, or none", () => {
    expect(holderOf(null)).toBe("none");
    expect(holderOf("ready sweep")).toBe("ready sweep");
  });
});

describe("stallTellMs", () => {
  it("is 5 s unless AFK_STALL_TELL_MS says otherwise", () => {
    expect(stallTellMs({})).toBe(5_000);
    expect(stallTellMs({ AFK_STALL_TELL_MS: "1000" })).toBe(1_000);
  });
});
