import { afterEach, describe, expect, it, vi } from "vitest";
import { constants } from "node:perf_hooks";

/**
 * The live heap is one per process (AFK-13490, Verification standard 2.15).
 * Next loads `live-heap.ts` once per bundle: the server readings' in
 * instrumentation, and the soak route's. Loading it twice under
 * `vi.resetModules` makes those two copies; a mark-compact one copy notes is
 * what the other reads, and the observer starts once. Its own file, because
 * it resets the module registry.
 */
afterEach(async () => {
  (await import("./live-heap")).resetLiveHeap();
  vi.resetModules();
});

describe("the live heap, across bundles", () => {
  it("is one reading and one observer, whichever copy noted it", async () => {
    vi.resetModules();
    const readings = await import("./live-heap");
    vi.resetModules();
    const route = await import("./live-heap");
    expect(route.noteGc).not.toBe(readings.noteGc);
    readings.noteGc({ detail: { kind: constants.NODE_PERFORMANCE_GC_MAJOR } }, () => [{ space_name: "old_space", space_used_size: 146 * 2 ** 20 }]);
    expect(route.liveHeapBytes()).toBe(146 * 2 ** 20);
    readings.observeLiveHeap();
    const g = globalThis as unknown as { __afkLiveHeap?: { observer: unknown } };
    const observer = g.__afkLiveHeap?.observer;
    route.observeLiveHeap();
    expect(g.__afkLiveHeap?.observer).toBe(observer);
  });
});
