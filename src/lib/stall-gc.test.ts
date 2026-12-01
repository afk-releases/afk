import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { gcAcross, gcWithin, gcWords, KEEP_MS, keptCount, startGcWatch, stopGcWatch, type Collection } from "./stall-gc";
import { busyHold, stallLine } from "./stall-log";

/**
 * What V8's collections took inside a stall (AFK-6912): a `held="none"` hold
 * that collections made says so on its line, and the stall trigger's
 * busy-wait reads next to none: no major collection, and only the
 * scavenges of `Date.now()`'s numbers, a fraction of a percent of it.
 */

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

/** The window's collections, read as the stall log reads them: at a later timer than the one that found the hold. */
const readAfter = (from: number, to: number) => new Promise<ReturnType<typeof gcAcross>>((r) => setTimeout(() => r(gcAcross(from, to)), 20));

const context = { role: "leader", live: 18, midTurn: 6, load: [3, 2, 1], freeMb: 900, rssMb: 1_400, heapMb: 1_033 };

describe("gcWithin", () => {
  it("counts the part of each collection inside the window, by kind", () => {
    const t = gcWithin(
      [
        { kind: "major", from: 900, ms: 200 },
        { kind: "minor", from: 1_500, ms: 30 },
        { kind: "minor", from: 1_600, ms: 20 },
        { kind: "major", from: 2_990, ms: 100 },
        { kind: "major", from: 5_000, ms: 100 },
      ],
      1_000,
      3_000,
    );
    expect(t.ms).toBeCloseTo(160);
    expect(t.byKind).toEqual({ major: 110, minor: 50 });
    expect(gcWords(t)).toBe("gc=160ms(major 110, minor 50)");
    expect(gcWords(gcWithin([], 0, 1))).toBe("gc=0ms");
  });
});

describe("collections in a stalled window, on a real thread", () => {
  afterEach(() => stopGcWatch());

  it("reads a collection forced inside a hold, and writes it on the stall line", async () => {
    startGcWatch();
    const from = Date.now();
    let garbage: object[] | null = [];
    for (let i = 0; i < 300_000; i++) garbage.push({ i, s: `row ${i}` });
    garbage = null;
    collect();
    collect();
    const to = Date.now();
    const gc = await readAfter(from, to);
    expect(gc!.ms).toBeGreaterThan(0);
    expect(gc!.byKind.major).toBeGreaterThan(0);
    const line = stallLine(new Date(to), { maxMs: to - from, p99Ms: 10, suppressed: 0, worstSuppressedMs: 0, held: "none", inFlight: [], gc }, context);
    // Kinds go by time, and a cold worker's scavenges can outweigh the major collection.
    expect(line).toMatch(/ held="none" inflight="" gc=\d+ms\((\w+ \d+, )*major \d+(, \w+ \d+)*\) role=leader /);
  });

  it("reads next to no collection in the stall trigger's busy-wait", async () => {
    startGcWatch();
    collect();
    // Past the forced collection, so it can't read as inside the hold.
    await new Promise((r) => setTimeout(r, 50));
    const from = Date.now();
    busyHold(600);
    const to = Date.now();
    const gc = await readAfter(from, to);
    expect(gc!.byKind.major ?? 0).toBe(0);
    expect(gc!.ms).toBeLessThan((to - from) * 0.05);
    const line = stallLine(new Date(to), { maxMs: to - from, p99Ms: 10, suppressed: 0, worstSuppressedMs: 0, held: "stall trigger", inFlight: [], gc }, context);
    expect(line).toMatch(/ held="stall trigger" inflight="" gc=\d{1,2}ms(\(minor \d+\))? role=leader /);
  });

  it("forgets collections older than two minutes as new ones arrive, with no stall reading them", async () => {
    startGcWatch();
    const watch = () => (globalThis as unknown as { __afkGcWatch: { kept: Collection[] } }).__afkGcWatch;
    // Two collections from before the window, as a quiet server's would be.
    watch().kept.unshift({ kind: "minor", from: Date.now() - KEEP_MS - 10_000, ms: 1 }, { kind: "major", from: Date.now() - KEEP_MS - 5_000, ms: 3 });
    collect();
    await new Promise((r) => setTimeout(r, 50));
    expect(keptCount()).toBeGreaterThan(0);
    expect(watch().kept.every((c) => c.from + c.ms >= Date.now() - KEEP_MS)).toBe(true);
  });

  it("is null where the watch never started", () => {
    expect(gcAcross(0, Date.now())).toBeNull();
  });
});
