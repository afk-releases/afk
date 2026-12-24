import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { Session } from "node:inspector";
import { bytesByOwner, heapSampledKeeps, ownFile, otherOwner, MAX_HEAP_MB, readEveryMs, readHeapSampled, SAMPLED, sampledKeeps, startHeapSampling, stopHeapSampling, type SampledNode } from "./heap-sampled";
import type { CallFrame } from "./stall-profile";

const MiB = 2 ** 20;

afterEach(() => {
  stopHeapSampling();
  vi.restoreAllMocks();
});

/** A frame at `url`, named as `nameFrame` names a source-mapped one. */
const frame = (functionName: string, url: string): CallFrame => ({ functionName, url, lineNumber: 0, columnNumber: 0 });
const node = (id: number, f: CallFrame, selfSize: number, children: SampledNode[] = []): SampledNode => ({ id, callFrame: f, selfSize, children });
const asIs = (f: CallFrame) => `${f.functionName} ${f.url}`;

describe("the sampled heap, by the afk file that made it (AFK-14333)", () => {
  it("names an afk frame by its file, and a package's, Node's or V8's by what made it", () => {
    expect(ownFile("payload src/lib/releases-read.ts:88")).toBe("src/lib/releases-read.ts");
    expect(ownFile("u src/lib/store/deliveries.ts (chunk-1.js:1:200)")).toBe("src/lib/store/deliveries.ts");
    expect(ownFile("x file:///app/src/lib/metrics-kept.ts:12:3")).toBe("src/lib/metrics-kept.ts");
    expect(ownFile("parse node_modules/postgres/src/connection.js:507")).toBeNull();
    expect(otherOwner(frame("en", "file:///app/node_modules/.pnpm/postgres@3.4.9/node_modules/postgres/src/connection.js"))).toBe("postgres");
    expect(otherOwner(frame("f", "file:///app/node_modules/.pnpm/@scope+pkg@1/node_modules/@scope/pkg/i.js"))).toBe("@scope/pkg");
    expect(otherOwner(frame("toString", "node:buffer"))).toBe("node:buffer");
    expect(otherOwner(frame("wrapSafe", "node:internal/modules/cjs/loader"))).toBe("node:internal/modules");
    expect(otherOwner(frame("(V8 API)", ""))).toBe("(V8 API)");
    expect(otherOwner(frame("", ""))).toBe("(native)");
    expect(otherOwner(frame("r", "file:///app/.next/server/chunks/ssr/[turbopack]_runtime.js"))).toBe("[turbopack]_runtime.js");
  });

  it("sums a sample's bytes into the nearest afk file above it, and one with none above into its maker", () => {
    const keep = frame("keep", "src/lib/releases-kept.ts");
    const build = frame("build", "src/lib/releases-read.ts");
    const parse = frame("parse", "node_modules/postgres/src/connection.js");
    const head = node(1, frame("(root)", ""), 0, [
      node(2, keep, 1 * MiB, [node(3, build, 10 * MiB, [node(4, parse, 5 * MiB)])]),
      node(5, parse, 3 * MiB),
      node(6, frame("(V8 API)", ""), 2 * MiB),
    ]);
    expect(bytesByOwner(head, asIs)).toEqual([
      { owner: "src/lib/releases-read.ts", bytes: 15 * MiB },
      { owner: "(no afk caller) postgres", bytes: 3 * MiB },
      { owner: "(no afk caller) (V8 API)", bytes: 2 * MiB },
      { owner: "src/lib/releases-kept.ts", bytes: 1 * MiB },
    ]);
  });

  it("writes the largest owners and the total, under keys the keeps' cap and the alert's keeps leave out", () => {
    const byOwner = [
      { owner: "src/lib/a.ts", bytes: 30 },
      { owner: "src/lib/b.ts", bytes: 20 },
      { owner: "src/lib/c.ts", bytes: 10 },
    ];
    expect(sampledKeeps(byOwner, 2)).toEqual({ [`${SAMPLED}total bytes`]: 60, [`${SAMPLED}src/lib/a.ts bytes`]: 30, [`${SAMPLED}src/lib/b.ts bytes`]: 20 });
  });

  it("writes again each owner an earlier read named, though it fell out of the largest, at 0 where it holds nothing (AFK-15042)", () => {
    const named = new Set<string>();
    sampledKeeps([{ owner: "src/lib/a.ts", bytes: 30 }, { owner: "src/lib/b.ts", bytes: 20 }, { owner: "src/lib/c.ts", bytes: 10 }], 2, named);
    expect(sampledKeeps([{ owner: "src/lib/c.ts", bytes: 40 }, { owner: "src/lib/a.ts", bytes: 30 }, { owner: "src/lib/b.ts", bytes: 5 }], 2, named)).toEqual({
      [`${SAMPLED}total bytes`]: 75,
      [`${SAMPLED}src/lib/a.ts bytes`]: 30,
      [`${SAMPLED}src/lib/b.ts bytes`]: 5,
      [`${SAMPLED}src/lib/c.ts bytes`]: 40,
    });
    expect(sampledKeeps([{ owner: "src/lib/c.ts", bytes: 40 }], 2, named)).toEqual({
      [`${SAMPLED}total bytes`]: 40,
      [`${SAMPLED}src/lib/a.ts bytes`]: 0,
      [`${SAMPLED}src/lib/b.ts bytes`]: 0,
      [`${SAMPLED}src/lib/c.ts bytes`]: 40,
    });
  });

  it("keeps an owner the read before named, once what it held has gone (AFK-15042)", async () => {
    startHeapSampling();
    let held: unknown[] | null = holdMany();
    await readHeapSampled(0);
    expect(heapSampledKeeps()[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]).toBeGreaterThan(20 * MiB);
    held = null;
    await readHeapSampled(readEveryMs({}));
    expect(heapSampledKeeps()[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]).toBeLessThan(MiB);
    expect(held).toBeNull();
  });

  it("names this file for what it holds, read beside a CPU profile's session that starts and stops", async () => {
    startHeapSampling();
    // The stall and promote profiles start and stop V8's CPU profiler on sessions of their own.
    const cpu = new Session();
    cpu.connect();
    cpu.post("Profiler.enable");
    cpu.post("Profiler.start");
    const held = holdMany();
    cpu.post("Profiler.stop");
    cpu.disconnect();
    await readHeapSampled(0);
    const keeps = heapSampledKeeps();
    expect(keeps[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]).toBeGreaterThan(20 * MiB);
    expect(keeps[`${SAMPLED}total bytes`]).toBeGreaterThanOrEqual(keeps[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]);
    expect(held.length).toBe(400);
  });

  it("reads every 4 hours unless the installation says otherwise, and never where it says 0", () => {
    expect(readEveryMs({})).toBe(4 * 3_600_000);
    expect(readEveryMs({ AFK_HEAP_SAMPLED_HOURS: "1" })).toBe(3_600_000);
    expect(readEveryMs({ AFK_HEAP_SAMPLED_HOURS: "0" })).toBe(0);
    expect(readEveryMs({ AFK_HEAP_SAMPLED_HOURS: "never" })).toBe(0);
    startHeapSampling({ AFK_HEAP_SAMPLED_HOURS: "0" });
    expect((globalThis as unknown as { __afkHeapSampled?: { session: unknown } }).__afkHeapSampled?.session).toBeNull();
  });

  it("reads again only once its interval has passed, and not before the sampler starts", async () => {
    const every = readEveryMs({});
    await readHeapSampled(0);
    expect(heapSampledKeeps()).toEqual({});
    startHeapSampling();
    await readHeapSampled(0);
    const first = heapSampledKeeps();
    const held = holdMany();
    await readHeapSampled(every - 1);
    expect(heapSampledKeeps()).toEqual(first);
    await readHeapSampled(every);
    expect(heapSampledKeeps()[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]).toBeGreaterThan(20 * MiB);
    expect(held.length).toBe(400);
  });

  it("reads nothing where the installation turned reads off, and no second read while one names its frames", async () => {
    startHeapSampling();
    await readHeapSampled(0, { env: { AFK_HEAP_SAMPLED_HOURS: "0" } });
    expect(heapSampledKeeps()).toEqual({});
    const held = holdMany();
    let second = 0;
    const first = readHeapSampled(0);
    await readHeapSampled(readEveryMs({}), { name: (f) => (second++, f.functionName) });
    await first;
    expect(second).toBe(0);
    expect(heapSampledKeeps()[`${SAMPLED}src/lib/heap-sampled.test.ts bytes`]).toBeGreaterThan(20 * MiB);
    expect(held.length).toBe(400);
  });

  it("says so where V8 answers the read with an error, once an interval, and writes nothing", async () => {
    const warn = vi.spyOn(log, "warn");
    startHeapSampling();
    const session = (globalThis as unknown as { __afkHeapSampled: { session: Session } }).__afkHeapSampled.session;
    session.post("HeapProfiler.stopSampling");
    await readHeapSampled(0);
    await readHeapSampled(readEveryMs({}) - 1);
    expect(warn.mock.calls.filter(([, words]) => /^the samples couldn't be read: /.test(String(words)))).toHaveLength(1);
    expect(heapSampledKeeps()).toEqual({});
  });

  it("skips a read past MAX_HEAP_MB, keeping the last read and writing the heap it skipped at", async () => {
    startHeapSampling();
    const held = holdMany();
    await readHeapSampled(0);
    const first = heapSampledKeeps();
    const past = (MAX_HEAP_MB + 1) * MiB;
    await readHeapSampled(readEveryMs({}), { heapBytes: () => past });
    expect(heapSampledKeeps()).toEqual({ ...first, [`${SAMPLED}skipped at heap bytes`]: past });
    // At the cap itself it reads.
    await readHeapSampled(2 * readEveryMs({}), { heapBytes: () => MAX_HEAP_MB * MiB });
    expect(heapSampledKeeps()[`${SAMPLED}skipped at heap bytes`]).toBeUndefined();
    expect(held.length).toBe(400);
  });
});

/** About 40 MiB held in 400 arrays, made here. */
function holdMany(): number[][] {
  const held: number[][] = [];
  for (let i = 0; i < 400; i++) held.push(Array.from({ length: 12_000 }, (_, j) => j + 0.5));
  return held;
}
