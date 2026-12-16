import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The sampled heap is one per process (AFK-14333, Verification standard
 * 2.15): instrumentation starts the sampler and the readings' clock reads it,
 * and Next may load `heap-sampled.ts` once per bundle. Loading it twice under
 * `vi.resetModules` makes two copies: the sampler starts once, and a read by
 * one is what the other writes. Its own file, because it resets the module
 * registry.
 */
afterEach(async () => {
  (await import("./heap-sampled")).stopHeapSampling();
  vi.resetModules();
});

describe("the sampled heap, across bundles", () => {
  it("is one sampler and one reading, whichever copy started or read it", async () => {
    vi.resetModules();
    const readings = await import("./heap-sampled");
    vi.resetModules();
    const clock = await import("./heap-sampled");
    expect(clock.readHeapSampled).not.toBe(readings.readHeapSampled);
    readings.startHeapSampling();
    const g = globalThis as unknown as { __afkHeapSampled?: { session: unknown } };
    const session = g.__afkHeapSampled?.session;
    expect(session).toBeTruthy();
    clock.startHeapSampling();
    expect(g.__afkHeapSampled?.session).toBe(session);
    await clock.readHeapSampled(0);
    expect(Object.keys(readings.heapSampledKeeps())).toContain(`${readings.SAMPLED}total bytes`);
    readings.stopHeapSampling();
    expect(clock.heapSampledKeeps()).toEqual({});
  });
});
