// AFK-12742. The memo kept an answer until 2,000 newer ones pushed it out,
// though none is served once `MEMO_KEEP_MS` has passed since it began, so a
// key asked once and never again, as each shared orders reading's `cell
// schedules <uuid> …` is, held its whole answer for hours on a leader. The
// minute sweep drops every such answer, and the memo counts what it keeps
// by kind of key, with the sizes its answers noted, for the heap's reading.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMO_KEEP_MS, forgetReads, kindOf, memoKeeps, remember, sweepDead } from "./read-memo";
import { Generations, currentRecorder, noteTables } from "./store/reads";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-02T00:10:00.000Z"));
  forgetReads();
});

afterEach(() => {
  forgetReads();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ID = "0b4c7d4e-9f1a-4c3b-8e2d-5a6f7b8c9d0e";

describe("the sweep of dead answers", () => {
  it("drops an answer asked once and never again once MEMO_KEEP_MS has passed since it began, and no sooner", async () => {
    await remember(`cell schedules ${ID} 1`, async () => "schedule", { sizeOf: () => 40 });
    expect(memoKeeps()).toEqual({ "read memo cell schedules <id> <n>": 1, "read memo cell schedules <id> <n> size": 40 });
    vi.advanceTimersByTime(MEMO_KEEP_MS - 1);
    expect(sweepDead()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(sweepDead()).toBe(1);
    expect(memoKeeps()).toEqual({});
  });

  it("keeps a live answer, and one dead answer stored after it, in the same walk, whatever their order", async () => {
    let n = 0;
    await remember("old key", async () => ++n);
    vi.advanceTimersByTime(MEMO_KEEP_MS / 2);
    await remember("young key", async () => ++n);
    vi.advanceTimersByTime(MEMO_KEEP_MS / 2);
    expect(sweepDead()).toBe(1);
    // The young answer still stands: asked again, it is not worked out again.
    expect(await remember("young key", async () => ++n)).toBe(2);
    expect(memoKeeps()).toEqual({ "read memo young key": 1 });
  });

  it("keeps an answer whose settle's recompute is still armed, which that recompute reads", async () => {
    const generations = new Generations();
    let computed = 0;
    const compute = async () => {
      computed++;
      noteTables(currentRecorder(), generations, ["t"]);
      return computed;
    };
    const opts = { settleMs: 5_000 };
    await remember("settling", compute, opts);
    generations.bump(["t"]);
    // A look answered from the settled answer arms its recompute.
    expect(await remember("settling", compute, opts)).toBe(1);
    vi.setSystemTime(Date.now() + MEMO_KEEP_MS);
    expect(sweepDead()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(computed).toBe(2);
  });

  it("counts a kind's entries and sizes down as a fresh answer replaces one", async () => {
    await remember("route /api/a", async () => "x", { sizeOf: () => 3 });
    vi.advanceTimersByTime(MEMO_KEEP_MS);
    await remember("route /api/a", async () => "xyzzy", { sizeOf: (v) => v.length });
    expect(memoKeeps()).toEqual({ "read memo route /api/a": 1, "read memo route /api/a size": 5 });
  });
});

describe("kindOf", () => {
  it("counts keys minted afresh for each reading under one kind, and a route by its path", () => {
    expect(kindOf(`cell schedules ${ID} 1764633600000 `)).toBe("cell schedules <id> <n>");
    expect(kindOf("up next cells 176463360")).toBe("up next cells <n>");
    expect(kindOf(`route /api/sessions/${ID}/fold?from=3 as person-1`)).toBe("route /api/sessions/<id>/fold");
  });
});
