import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { clockStarted, clockStatus, nudgeClock, setScheduler, startClock } from "./clock";
import { BOOT_JITTER_MS } from "./boot-jitter";
import { CLOCKS, startClocks } from "./clocks";
import type { ClockSpec } from "./clock";

/** Fake timers under the registry: `advance` runs what comes due, settling each tick's promise. */
function fakeTime(random: () => number = () => 0.5) {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; every: number | null; fn: () => void }>();
  const restore = setScheduler({
    now: () => now,
    random,
    setTimeout: (fn, ms) => (timers.set(++seq, { at: now + ms, every: null, fn }), seq),
    clearTimeout: (h) => void timers.delete(h as number),
    setInterval: (fn, ms) => (timers.set(++seq, { at: now + ms, every: ms, fn }), seq),
    clearInterval: (h) => void timers.delete(h as number),
  });
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every === null) timers.delete(id);
      else t.at += t.every;
      t.fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    now = end;
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { advance, restore, live: () => timers.size };
}

let time: ReturnType<typeof fakeTime>;
beforeEach(() => {
  time = fakeTime();
});
afterEach(() => time.restore());

describe("startClock", () => {
  it("ticks first within the boot jitter, then on its interval", async () => {
    const tick = vi.fn();
    startClock({ name: "a", everyMs: 60_000, tick });
    await time.advance(BOOT_JITTER_MS / 2 - 1);
    expect(tick).not.toHaveBeenCalled();
    await time.advance(1);
    expect(tick).toHaveBeenCalledTimes(1);
    await time.advance(60_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("spreads clocks of one period across it after their first ticks, each still every everyMs (AFK-2342)", async () => {
    const every = 5 * 60_000;
    const ticks = new Map<string, number[]>();
    const names = ["a", "b", "c", "d", "e", "f"];
    // Started together, with one boot jitter: every first tick is in the same instant.
    for (const name of names) startClock({ name, everyMs: every, tick: (at) => void ticks.set(name, [...(ticks.get(name) ?? []), at.getTime()]) });
    startClock({ name: "ten", everyMs: 2 * every, tick: (at) => void ticks.set("ten", [...(ticks.get("ten") ?? []), at.getTime()]) });
    await time.advance(BOOT_JITTER_MS + 6 * every);
    const first = ticks.get("a")![0];
    for (const name of [...names, "ten"]) expect(ticks.get(name)![0]).toBe(first);
    const later = [...ticks.values()].flatMap((at) => at.slice(1));
    expect(new Set(later).size).toBe(later.length);
    // Seven clocks on one five-minute grid: no two within a tenth of the period less a step.
    const phases = [...ticks.values()].map((at) => at[1] % every).sort((x, y) => x - y);
    const gaps = phases.map((p, i) => (i + 1 < phases.length ? phases[i + 1] - p : every - p + phases[0]));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(every / 10);
    for (const at of ticks.values()) {
      expect(at.length).toBeGreaterThanOrEqual(3);
      for (let i = 2; i < at.length; i++) expect(at[i] - at[i - 1]).toBe(at === ticks.get("ten") ? 2 * every : every);
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(at === ticks.get("ten") ? every : every / 2);
    }
  });

  it("ticks at once, or after a set delay, when its spec says so", async () => {
    const now = vi.fn();
    const later = vi.fn();
    startClock({ name: "now", everyMs: 60_000, first: "now", tick: now });
    startClock({ name: "later", everyMs: 60_000, first: 10_000, tick: later });
    await time.advance(0);
    expect(now).toHaveBeenCalledTimes(1);
    await time.advance(9_999);
    expect(later).not.toHaveBeenCalled();
    await time.advance(1);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("started twice under one name, runs once: the second start replaces the first", async () => {
    const one = vi.fn();
    const two = vi.fn();
    startClock({ name: "a", everyMs: 60_000, first: "now", tick: one });
    startClock({ name: "a", everyMs: 60_000, first: "now", tick: two });
    await time.advance(60_000);
    expect(one).not.toHaveBeenCalled();
    expect(two).toHaveBeenCalledTimes(2);
    // One interval and nothing else pending: no orphan from the first start.
    expect(time.live()).toBe(1);
  });

  it("never overlaps a tick still running, even one an earlier start began", async () => {
    let release!: () => void;
    const slow = vi.fn(() => new Promise<void>((r) => (release = r)));
    startClock({ name: "a", everyMs: 1_000, first: "now", tick: slow });
    await time.advance(0);
    expect(slow).toHaveBeenCalledTimes(1);
    const fresh = vi.fn();
    startClock({ name: "a", everyMs: 1_000, first: "now", tick: fresh });
    await time.advance(3_000);
    expect(fresh).not.toHaveBeenCalled();
    expect(slow).toHaveBeenCalledTimes(1);
    release();
    await time.advance(0);
    await time.advance(1_000);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("drops a run asked for mid-tick, or with coalesce runs it once after", async () => {
    let release!: () => void;
    let calls = 0;
    const tick = () => (++calls === 1 ? new Promise<void>((r) => (release = r)) : undefined);
    const clock = startClock({ name: "c", everyMs: 600_000, first: "now", coalesce: 3_000, tick });
    await time.advance(0);
    clock.nudge();
    clock.nudge();
    await time.advance(0);
    expect(calls).toBe(1);
    release();
    await time.advance(0);
    await time.advance(2_999);
    expect(calls).toBe(1);
    await time.advance(1);
    expect(calls).toBe(2);

    let calls2 = 0;
    let release2!: () => void;
    const plain = startClock({
      name: "d",
      everyMs: 600_000,
      first: "now",
      tick: () => (++calls2 === 1 ? new Promise<void>((r) => (release2 = r)) : undefined),
    });
    await time.advance(0);
    plain.nudge();
    await time.advance(0);
    release2();
    await time.advance(10_000);
    expect(calls2).toBe(1);
  });

  it("keeps the sooner of two nudges, and a tick's againInMs asks for one more run", async () => {
    const tick = vi.fn().mockReturnValueOnce({ againInMs: 5_000 }).mockReturnValue(undefined);
    const clock = startClock({ name: "n", everyMs: 600_000, first: 100_000, tick });
    clock.nudge(2_000);
    clock.nudge(50_000);
    await time.advance(2_000);
    expect(tick).toHaveBeenCalledTimes(1);
    await time.advance(5_000);
    expect(tick).toHaveBeenCalledTimes(2);
    await time.advance(100_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("ignores a bare number a tick returns, such as a count of rows pruned", async () => {
    const tick = vi.fn().mockResolvedValue(0);
    startClock({ name: "counts", everyMs: 60_000, first: "now", tick });
    await time.advance(59_999);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("records a failing tick and goes on ticking", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    const tick = vi.fn().mockRejectedValueOnce(new Error("pool exhausted")).mockResolvedValue(undefined);
    startClock({ name: "flaky sweep", everyMs: 1_000, first: "now", tick });
    await time.advance(0);
    expect(error).toHaveBeenCalledWith("clock", "the flaky sweep failed", expect.any(Error));
    expect(clockStatus()[0]).toMatchObject({ name: "flaky sweep", lastError: "pool exhausted", runs: 1, running: false });
    await time.advance(1_000);
    expect(clockStatus()[0]).toMatchObject({ lastError: null, runs: 2 });
    error.mockRestore();
  });

  it("says when each clock started, last ran and is next due", async () => {
    startClock({ name: "s", everyMs: 60_000, first: "now", tick: () => {} });
    await time.advance(0);
    const [s] = clockStatus();
    expect(s.startedAt).toBe(new Date(1_000_000).toISOString());
    expect(s.lastRanAt).toBe(new Date(1_000_000).toISOString());
    expect(s.nextDueAt).toBe(new Date(1_060_000).toISOString());
    expect(s.lastMs).toBe(0);
  });

  it("runs a hub's clock only on a hub, and the dev server's only off one", () => {
    const was = process.env.AFK_HUB;
    try {
      delete process.env.AFK_HUB;
      startClock({ name: "hub only", everyMs: 1_000, on: "hub", tick: () => {} });
      startClock({ name: "dev only", everyMs: 1_000, on: "dev", tick: () => {} });
      expect(clockStarted("hub only")).toBe(false);
      expect(clockStarted("dev only")).toBe(true);
    } finally {
      if (was === undefined) delete process.env.AFK_HUB;
      else process.env.AFK_HUB = was;
    }
  });

  it("does its start's wiring before any tick, on every start", async () => {
    const order: string[] = [];
    const spec = { name: "w", everyMs: 1_000, first: "now" as const, onStart: () => order.push("wired"), tick: () => void order.push("tick") };
    startClock(spec);
    startClock(spec);
    await time.advance(0);
    expect(order).toEqual(["wired", "wired", "tick"]);
  });

  it("is nudged by name from anywhere, and a name not started is nothing", async () => {
    const tick = vi.fn();
    startClock({ name: "by name", everyMs: 600_000, first: 600_000, tick });
    nudgeClock("by name", 3_000);
    nudgeClock("nobody");
    await time.advance(3_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("stop takes a clock's timers away", async () => {
    const tick = vi.fn();
    const clock = startClock({ name: "a", everyMs: 1_000, first: "now", tick });
    clock.stop();
    await time.advance(5_000);
    expect(tick).not.toHaveBeenCalled();
    expect(time.live()).toBe(0);
    expect(clockStarted("a")).toBe(false);
  });
});

describe("the clocks the server starts", () => {
  it("each loads a spec, and no two share a name", async () => {
    const specs = await Promise.all(CLOCKS.map((c) => c.load()));
    for (const spec of specs) {
      expect(spec.name).toBeTruthy();
      expect(spec.everyMs).toBeGreaterThan(0);
    }
    expect(new Set(specs.map((s) => s.name)).size).toBe(specs.length);
  });

  // AFK-2342: the hub's own mix, each clock with a jitter of its own.
  it("keeps a hub's clocks of five minutes or more apart once they're on their intervals", async () => {
    const was = process.env.AFK_HUB;
    process.env.AFK_HUB = "1";
    try {
      // Before the lease (`instrumentation.ts`), then `clocks.ts`, in that order.
      const early = await Promise.all([
        import("./stall-log").then((m) => m.stallFlushClock),
        import("./server-readings").then((m) => m.serverReadingsClock),
        import("./route-timings").then((m) => m.routeTimingsClock),
        import("./door-log").then((m) => m.doorLogClock),
        import("./health-metrics-clock").then((m) => m.healthMetricsClock),
      ]);
      const hub = [...early, ...(await Promise.all(CLOCKS.map((c) => c.load())))].filter((spec: ClockSpec) => (spec.on ?? "both") !== "dev");
      for (const seed of [1, 7, 42]) {
        time.restore();
        let x = seed;
        time = fakeTime(() => ((x = (x * 48_271) % 2_147_483_647) / 2_147_483_647));
        const ticks = new Map<string, number[]>();
        for (const spec of hub) {
          startClock({ name: spec.name, everyMs: spec.everyMs, first: spec.first, tick: (at) => void ticks.set(spec.name, [...(ticks.get(spec.name) ?? []), at.getTime()]) });
        }
        // Long enough for an hourly clock first ticking an hour in to be on its interval.
        await time.advance(4 * 3_600_000);
        const from = 1_000_000 + 3 * 3_600_000;
        const long = hub.filter((spec) => spec.everyMs >= 5 * 60_000);
        expect(long.length).toBeGreaterThan(30);
        const starts = long.flatMap((spec) => ticks.get(spec.name)!.filter((at) => at >= from).map((at) => ({ at, name: spec.name }))).sort((a, b) => a.at - b.at);
        let closest = Infinity;
        let crowd = 0;
        for (let i = 0; i < starts.length; i++) {
          if (i > 0 && starts[i].name !== starts[i - 1].name) closest = Math.min(closest, starts[i].at - starts[i - 1].at);
          let j = i;
          while (j < starts.length && starts[j].at < starts[i].at + 10_000) j++;
          crowd = Math.max(crowd, j - i);
        }
        expect(closest).toBeGreaterThanOrEqual(3_000);
        expect(crowd).toBeLessThanOrEqual(3);
      }
    } finally {
      if (was === undefined) delete process.env.AFK_HUB;
      else process.env.AFK_HUB = was;
    }
  });

  it("started twice, as a second register() would, runs each once", async () => {
    expect(await startClocks()).toEqual([]);
    expect(await startClocks()).toEqual([]);
    const names = clockStatus().map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    // Each clock holds one interval and its first tick: nothing from the first start is left.
    expect(time.live()).toBe(names.length * 2);
  });
});

describe("clocksAcross", () => {
  it("names a clock whose last tick spanned the moment, or whose tick is running now", async () => {
    let release!: () => void;
    startClock({ name: "held", everyMs: 3_600_000, first: 0, tick: () => {} });
    startClock({ name: "slow", everyMs: 3_600_000, first: 0, tick: () => new Promise<void>((r) => (release = r)) });
    await time.advance(0);
    const { clocksAcross } = await import("./clock");
    expect(clocksAcross(0, 2_000_000)).toEqual(["held", "slow"]);
    expect(clocksAcross(1_000_001, 2_000_000)).toEqual(["slow"]);
    release();
    await time.advance(0);
    expect(clocksAcross(1_000_001, 2_000_000)).toEqual([]);
    expect(clocksAcross(500_000, 999_999)).toEqual([]);
  });
});
