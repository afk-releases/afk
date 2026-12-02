// AFK-12742. The leader's heap climbed about 1 GB across a lead with no
// reading of what held it, and a heap snapshot or the hold profiler holds the
// thread past what a hub can spare. The reading counts each keep instead.

import { describe, expect, it } from "vitest";
import { globalKeeps, heapSpaces, MAX_FIELDS, readKeeps } from "./heap-keeps";

describe("globalKeeps", () => {
  it("counts each keep under an afk name, and each counted field of one that is an object", () => {
    const root = {
      __afkFolds: new Map([["a", 1], ["b", 2]]),
      __harnessLiveSessions: new Set(["s"]),
      __afkList: [1, 2, 3],
      __afkState: { folds: new Map([["a", 1]]), bytes: 9, held: [], name: "x" },
      __afkFlag: true,
      notOurs: new Map([["a", 1]]),
    };
    expect(globalKeeps(root)).toEqual({ __afkFolds: 2, __harnessLiveSessions: 1, __afkList: 3, "__afkState.folds": 1, "__afkState.held": 0 });
  });

  it("reads an object with more than MAX_FIELDS fields as a dictionary, by its count of keys alone", () => {
    const dict = Object.fromEntries(Array.from({ length: MAX_FIELDS + 1 }, (_, i) => [`s${i}`, new Map([["a", 1]])]));
    expect(globalKeeps({ __afkBySession: dict })).toEqual({ __afkBySession: MAX_FIELDS + 1 });
  });

  it("passes over a keep whose getter throws", () => {
    const root = Object.defineProperty({ __afkFine: [1] }, "__afkBroken", {
      get() {
        throw new Error("no");
      },
      enumerable: true,
    });
    expect(globalKeeps(root)).toEqual({ __afkFine: 1 });
  });
});

describe("readKeeps", () => {
  it("reads V8's spaces and the fold cache in bytes beside the keeps, in this process", () => {
    const read = readKeeps();
    expect(read["v8 old_space bytes"]).toBeGreaterThan(0);
    expect(read["fold cache bytes"]).toBeGreaterThanOrEqual(0);
    expect(Object.keys(heapSpaces())).toContain("external bytes");
  });
});
