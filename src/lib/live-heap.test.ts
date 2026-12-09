import { afterEach, describe, expect, it } from "vitest";
import { constants } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { keepReading, liveHeapBytes, lowestReading, noteGc, observeLiveHeap, oldGenerationBytes, resetLiveHeap, type Kept } from "./live-heap";

const MiB = 2 ** 20;

afterEach(() => resetLiveHeap());

describe("the old generation the newest mark-compact left (AFK-13490)", () => {
  /** The dec807a copy's spaces after a full collection on 9 Dec 2026, in MiB. */
  const spaces = (young: number) => [
    { space_name: "read_only_space", space_used_size: 0 },
    { space_name: "new_space", space_used_size: young * MiB },
    { space_name: "old_space", space_used_size: 146 * MiB },
    { space_name: "code_space", space_used_size: 19 * MiB },
    { space_name: "trusted_space", space_used_size: 13 * MiB },
    { space_name: "new_large_object_space", space_used_size: 3 * MiB },
    { space_name: "large_object_space", space_used_size: 24 * MiB },
  ];

  it("counts every space but the young generation's, however far new space has refilled", () => {
    expect(oldGenerationBytes(spaces(0))).toBe(202 * MiB);
    expect(oldGenerationBytes(spaces(120))).toBe(202 * MiB);
  });

  it("keeps a mark-compact's reading and leaves a scavenge's and an incremental step's out", () => {
    expect(liveHeapBytes()).toBeNull();
    noteGc({ detail: { kind: constants.NODE_PERFORMANCE_GC_MINOR } }, () => spaces(10));
    noteGc({ detail: { kind: constants.NODE_PERFORMANCE_GC_INCREMENTAL } }, () => spaces(10));
    noteGc({ detail: null }, () => spaces(10));
    expect(liveHeapBytes()).toBeNull();
    noteGc({ detail: { kind: constants.NODE_PERFORMANCE_GC_MAJOR } }, () => spaces(10));
    expect(liveHeapBytes()).toBe(202 * MiB);
  });

  it("keeps a figure's lowest over its window, and its newest once the window holds nothing", () => {
    const kept: Kept[] = [];
    keepReading(kept, 0, 300, 600);
    keepReading(kept, 100, 250, 600);
    keepReading(kept, 200, 280, 600);
    expect(lowestReading(kept, 200, 600)).toBe(250);
    // At 700 the reading of 0 has left the window, and at 800 the reading of 100 too.
    keepReading(kept, 800, 290, 600);
    expect(kept.map((k) => k.at)).toEqual([800]);
    expect(lowestReading(kept, 800, 600)).toBe(290);
    expect(lowestReading(kept, 5_000, 600)).toBe(290);
    expect(lowestReading([], 0, 600)).toBeNull();
  });

  it("reads this process's own full collection through the gc observer", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    observeLiveHeap();
    gc();
    // The observer's callback runs after the collection, on a later turn.
    for (let i = 0; i < 50 && liveHeapBytes() === null; i++) await new Promise((r) => setTimeout(r, 10));
    expect(liveHeapBytes()).toBeGreaterThan(MiB);
  });
});
