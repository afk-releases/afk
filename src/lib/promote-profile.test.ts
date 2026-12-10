import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { byOwnFrame, forgetPromoteProfile, profiledTick, PROFILE_EVERY_MS, TickParts } from "./promote-profile";
import { answerTap } from "./store/answer-tap";
import { endServerProfile, holdProfiler, profileUnexplainedHold, profiling, startServerProfile, type CpuProfile } from "./stall-profile";
import { forgetThreadShare, noteHeldLook, sharing } from "./thread-share";

/**
 * Busy-waits `ms` on the thread, under a name the line must find, reading
 * `performance.now()` once every 10,000 spins as stall-profile.test.ts's
 * does, so its own frame takes the samples (AFK-8742).
 */
function holdTheThreadInATick(ms: number): void {
  const until = performance.now() + ms;
  for (let spins = 0; spins++ % 10_000 !== 0 || performance.now() < until; ) {
    // The tick's work.
  }
}

/** The `promote-profile` lines the log was handed, as `read_hub_log` reads them. */
const lines = () => vi.mocked(log.info).mock.calls.filter((c) => c[0] === "promote-profile").map((c) => String(c[1]));

describe("a promote sweep tick under the profiler (AFK-13771)", () => {
  afterEach(() => {
    forgetPromoteProfile();
    holdProfiler(null);
    endServerProfile("the test ended", { pending: null });
    vi.restoreAllMocks();
  });

  it("names the frame that held the thread, by afk's own file, with the tick's wall, its CPU and each part by product", async () => {
    vi.spyOn(log, "info");
    await profiledTick(async (parts) => {
      await parts.time("acme", "promotionsDue", async () => holdTheThreadInATick(400));
      await parts.time("globex", "policy", async () => {});
    });
    const line = lines().at(-1)!;
    expect(line).toMatch(/^a tick ended: wall \d+ms, thread on CPU \d+ms \(start \d+ms, heap \d+MB, every 1ms\); parts acme promotionsDue \d{3}ms, globex policy \d+ms; samples \d+/);
    expect(line).toMatch(/top \d+ms holdTheThreadInATick \S*src\/lib\/promote-profile\.test\.ts:\d+/);
    expect(line).toMatch(/by afk's own frame \d{2,}ms holdTheThreadInATick \S*src\/lib\/promote-profile\.test\.ts:\d+/);
    expect(profiling()).toBe(false);
  });

  it("profiles one tick in six hours, and the next once they have passed", async () => {
    vi.spyOn(log, "info");
    const now = Date.now();
    await profiledTick(async () => {}, { now });
    await profiledTick(async () => {}, { now: now + PROFILE_EVERY_MS - 1 });
    expect(lines()).toHaveLength(1);
    await profiledTick(async () => {}, { now: now + PROFILE_EVERY_MS });
    expect(lines()).toHaveLength(2);
  });

  it("keeps when it last profiled across module copies, so a second bundle's tick waits out the six hours (rule 2.15)", async () => {
    vi.spyOn(log, "info");
    const now = Date.now();
    await profiledTick(async () => {}, { now });
    vi.resetModules();
    const second = await import("./promote-profile");
    const { profiling: secondProfiling } = await import("./stall-profile");
    let sampled: boolean | null = null;
    await second.profiledTick(async () => void (sampled = secondProfiling()), { now: now + 60_000 });
    expect(sampled).toBe(false);
    await second.profiledTick(async () => void (sampled = secondProfiling()), { now: now + PROFILE_EVERY_MS });
    expect(sampled).toBe(true);
  });

  it("writes its line at the cap while the tick runs on, and once only", async () => {
    vi.spyOn(log, "info");
    let release = () => {};
    const tick = profiledTick(() => new Promise<void>((r) => (release = r)), { maxMs: 50 });
    await new Promise((r) => setTimeout(r, 120));
    expect(lines()).toEqual([expect.stringMatching(/^a tick still running at 0 s: wall \d+ms/)]);
    expect(profiling()).toBe(false);
    release();
    await tick;
    expect(lines()).toHaveLength(1);
  });

  it("starts nothing while another window holds the profiler, and holds it against the stall profile while it runs", async () => {
    vi.spyOn(log, "info");
    holdProfiler("another");
    await profiledTick(async () => {});
    expect(lines()).toHaveLength(0);
    holdProfiler(null);
    let during = false;
    await profiledTick(async () => {
      startServerProfile("me leads");
      during = profiling();
    });
    expect(during).toBe(true);
    expect(profiling()).toBe(false);
    // A hold met while it runs neither opens the after-hold window nor spends that window's ten minutes.
    const later = Date.now() + 10 * PROFILE_EVERY_MS;
    const hold = { ms: 3_000, endedAt: Date.now(), gcMs: 0, role: "leader" };
    holdProfiler("promote sweep");
    expect(profileUnexplainedHold(hold, { now: later })).toBe(false);
    holdProfiler(null);
    expect(profileUnexplainedHold(hold, { now: later })).toBe(true);
  });

  it("starts nothing while a thread-share window times the thread's resumes", async () => {
    vi.spyOn(log, "info");
    const at = Date.now();
    for (const t of [at - 2_000, at - 1_000, at]) noteHeldLook(t, 1_500, 1_000);
    expect(sharing()).toBe(true);
    let sampled: boolean | null = null;
    await profiledTick(async () => void (sampled = profiling()));
    forgetThreadShare();
    expect(sampled).toBe(false);
    expect(lines()).toHaveLength(0);
  });

  it("isn't started past its heap bound, says so once, and still runs the tick", async () => {
    vi.spyOn(log, "info");
    let ran = 0;
    await profiledTick(async () => void ran++, { maxHeapMb: 1 });
    await profiledTick(async () => void ran++, { maxHeapMb: 1 });
    expect(ran).toBe(2);
    expect(lines()).toEqual([expect.stringMatching(/^not profiled, since at a heap of \d+MB \(past 1MB\)/)]);
  });

  it("sums the rows the sweep's own statements read, and not another's", async () => {
    vi.spyOn(log, "info");
    let asker = "clock promote sweep";
    await profiledTick(
      async () => {
        const tap = answerTap()!;
        tap({ text: "SELECT * FROM deliveries\n WHERE product_id = $1", rows: 40, bytes: 300 * 1024 });
        tap({ text: "SELECT * FROM deliveries WHERE product_id = $1", rows: 2, bytes: 20 * 1024 });
        asker = "GET /api/inbox";
        tap({ text: "SELECT * FROM todos", rows: 900, bytes: 900 * 1024 });
      },
      { by: () => asker },
    );
    const line = lines().at(-1)!;
    expect(line).toMatch(/rows read 2x 42 rows 320KB "SELECT \* FROM deliveries WHERE product_id = \$1"$/);
    expect(answerTap()).toBeNull();
  });
});

describe("a part's time, through a world whose calls are timed", () => {
  it("times a promise to its settling and keeps a plain answer synchronous", async () => {
    const parts = new TickParts();
    const world = { slow: async () => await new Promise((r) => setTimeout(() => r(7), 30)), now: () => 5, fails: async () => Promise.reject(new Error("no")) };
    const timed = parts.timed("acme promote", world);
    expect(timed.now()).toBe(5);
    expect(await timed.slow()).toBe(7);
    await expect(timed.fails()).rejects.toThrow("no");
    expect(parts.ms.get("acme promote slow")).toBeGreaterThanOrEqual(25);
    expect([...parts.ms.keys()].sort()).toEqual(["acme promote fails", "acme promote now", "acme promote slow"]);
  });

  it("names the most first, and sums the parts past eight", () => {
    const parts = new TickParts();
    for (let i = 1; i <= 10; i++) parts.ms.set(`acme p${i}`, i * 10);
    expect(parts.words()).toBe("acme p10 100ms, acme p9 90ms, acme p8 80ms, acme p7 70ms, acme p6 60ms, acme p5 50ms, acme p4 40ms, acme p3 30ms, 2 more 30ms");
  });
});

describe("a profile summed by afk's nearest own frame", () => {
  const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 0, columnNumber: 0 });
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)", ""), children: [2, 5, 6] },
      { id: 2, callFrame: frame("judgeChain", "/app/src/lib/delivery/chain.ts"), children: [3] },
      { id: 3, callFrame: frame("parse", "/app/node_modules/yaml/dist/index.js"), children: [4] },
      { id: 4, callFrame: frame("RegExp: s3cr3t", ""), children: [] },
      { id: 5, callFrame: frame("onData", "/app/node_modules/postgres/src/connection.js"), children: [] },
      { id: 6, callFrame: frame("(garbage collector)", ""), children: [] },
    ],
    startTime: 0,
    endTime: 7_000,
    samples: [2, 3, 3, 4, 5, 5, 6],
    timeDeltas: [1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000],
  };

  it("counts a package's frame as the afk frame that called it, one with none as no afk caller, and leaves out V8's own", () => {
    const named = byOwnFrame(profile, (f) => `${f.functionName} ${f.url}`);
    expect(named).toEqual([
      { frame: "judgeChain /app/src/lib/delivery/chain.ts", ms: 4 },
      { frame: "(no afk caller)", ms: 2 },
    ]);
  });

  it("names a regular expression's frame without its source", () => {
    const named = byOwnFrame({ ...profile, nodes: profile.nodes.map((n) => (n.id === 4 ? { ...n, callFrame: frame("RegExp: s3cr3t", "/app/src/lib/redaction.ts") } : n)) }, (f) => `${f.functionName} ${f.url}`);
    expect(named.map((n) => n.frame)).toContain("RegExp /app/src/lib/redaction.ts");
    expect(JSON.stringify(named)).not.toContain("s3cr3t");
  });
});
