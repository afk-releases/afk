// AFK-9105. While sessions work, the live map and their tables move every
// second, and the Inbox and status were worked out again at nearly every
// move. With `settleMs`, an answer stands that long while only the line has
// moved; a person's press since it began breaks that, and a look answered
// from a settled answer arms one recompute at the settle's end, which
// nudges where the answer changed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeCount } from "./live";
import { log } from "./log";
import { noteFollowingPress, notePress, requestNote, withRequestNote, type RequestNote } from "./request-note";
import { MEMO_KEEP_MS, forgetReads, remember, sayFresh, setLiveFingerprint, standUntil } from "./read-memo";
import { Generations, currentRecorder, noteTables } from "./store/reads";

const SETTLE_MS = 5_000;

/** A read of one table of its own, counting its computations, its answer whatever `answer` says. */
function table() {
  const generations = new Generations();
  const state = { computed: 0, answer: "first" as string, fail: false };
  const compute = async () => {
    state.computed++;
    if (state.fail) throw new Error("the read failed");
    noteTables(currentRecorder(), generations, ["t"]);
    return { answer: state.answer };
  };
  return { generations, state, compute, write: () => generations.bump(["t"]) };
}

/** The live map's fingerprint, which the test moves: a read that reads the map stands on it. */
let live = "a";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-11-22T14:54:40.000Z"));
  forgetReads();
  setLiveFingerprint(() => live);
});

afterEach(() => {
  forgetReads();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const opts = (more: object = {}) => ({ settleMs: SETTLE_MS, changed: (a: { answer: string }, b: { answer: string }) => a.answer !== b.answer, ...more });

describe("a settled answer", () => {
  it("stands while only the line has written what it read, and is read afresh once the settle is over", async () => {
    const t = table();
    const first = await remember("settle line", t.compute, opts());
    t.write();
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(await remember("settle line", t.compute, opts())).toBe(first);
    expect(t.state.computed).toBe(1);
    vi.advanceTimersByTime(1);
    t.write();
    expect(await remember("settle line", t.compute, opts())).not.toBe(first);
    expect(t.state.computed).toBeGreaterThanOrEqual(2);
  });

  it("stands while the live map moves", async () => {
    const t = table();
    const read = async () => {
      const r = currentRecorder();
      if (r) r.live = true;
      return await t.compute();
    };
    const first = await remember("settle live", read, opts());
    live = "b";
    expect(await remember("settle live", read, opts())).toBe(first);
    expect(t.state.computed).toBe(1);
  });

  it("is read afresh at once after a person's press", async () => {
    const t = table();
    const first = await remember("settle press", t.compute, opts());
    t.write();
    notePress();
    expect(await remember("settle press", t.compute, opts())).not.toBe(first);
    expect(t.state.computed).toBe(2);
  });

  it("is read afresh after a change that follows a press only where it asks so, as status does of the Inbox's summary", async () => {
    const t = table();
    const plain = await remember("settle plain", t.compute, opts());
    const follows = await remember("settle follows", t.compute, opts({ follows: true }));
    t.write();
    noteFollowingPress();
    expect(await remember("settle plain", t.compute, opts())).toBe(plain);
    expect(await remember("settle follows", t.compute, opts({ follows: true }))).not.toBe(follows);
  });

  it("is read afresh where a press came while it was being worked out", async () => {
    const t = table();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      const out = await t.compute();
      await gate;
      return out;
    };
    const flight = remember("settle mid", slow, opts());
    t.write();
    notePress();
    release();
    const first = await flight;
    expect(await remember("settle mid", t.compute, opts())).not.toBe(first);
  });

  it("is read past the settle by a caller that asks for it fresh", async () => {
    const t = table();
    const first = await remember("settle fresh", t.compute, opts());
    t.write();
    expect(await remember("settle fresh", t.compute, opts({ fresh: true }))).not.toBe(first);
  });
});

describe("the recompute at a settle's end", () => {
  it("runs once a look was answered from a settled answer, and nudges only where the answer changed", async () => {
    const t = table();
    await remember("settle trail", t.compute, opts());
    t.write();
    await remember("settle trail", t.compute, opts());
    await remember("settle trail", t.compute, opts());
    const before = changeCount();
    // The answer the line wrote is the same: worked out again, and no nudge.
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(t.state.computed).toBe(2);
    expect(changeCount()).toBe(before);

    // A write that changes it: the recompute nudges, and the next look is answered from it.
    t.write();
    t.state.answer = "second";
    await remember("settle trail", t.compute, opts());
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(t.state.computed).toBe(3);
    expect(changeCount()).toBeGreaterThan(before);
    expect((await remember("settle trail", t.compute, opts())).answer).toBe("second");
    expect(t.state.computed).toBe(3);
  });

  it("never runs with no look answered from a settled answer", async () => {
    const t = table();
    await remember("settle idle", t.compute, opts());
    t.write();
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 3);
    expect(t.state.computed).toBe(1);
  });

  it("is counted as settled in the memo's lines", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    sayFresh();
    info.mockClear();
    const t = table();
    await remember("settle counted", t.compute, opts());
    t.write();
    await remember("settle counted", t.compute, opts());
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    sayFresh();
    expect(info).toHaveBeenCalledWith("read-memo", "settle counted computed 2 times: first 1, settled 1");
  });

  it("logs a recompute that fails, and the settled answer stands until its settle and bucket say", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    const t = table();
    const first = await remember("settle fails", t.compute, opts());
    t.write();
    await remember("settle fails", t.compute, opts());
    t.state.fail = true;
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(error).toHaveBeenCalledWith("read-memo", "reading settle fails at the end of its settle failed", expect.any(Error));
    t.state.fail = false;
    expect(await remember("settle fails", t.compute, opts())).not.toBe(first);
  });
});

describe("a settled answer that stands to its net (AFK-12538)", () => {
  const toNet = (more: object = {}) => opts({ settlesToNet: true, ...more });

  it("answers a look past the settle from the last answer, and arms one recompute at once for every look until it lands", async () => {
    const t = table();
    const first = await remember("net look", t.compute, toNet());
    t.write();
    t.state.answer = "second";
    vi.advanceTimersByTime(20_000);
    const before = changeCount();
    for (let i = 0; i < 3; i++) expect(await remember("net look", t.compute, toNet())).toBe(first);
    expect(t.state.computed).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state.computed).toBe(2);
    expect(changeCount()).toBeGreaterThan(before);
    expect((await remember("net look", t.compute, toNet())).answer).toBe("second");
    expect(t.state.computed).toBe(2);
  });

  it("arms the recompute a settle after the answer began, for a look inside it", async () => {
    const t = table();
    await remember("net early", t.compute, toNet());
    t.write();
    await remember("net early", t.compute, toNet());
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
    expect(t.state.computed).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state.computed).toBe(2);
  });

  it("stands no longer than its net", async () => {
    const t = table();
    const first = await remember("net end", t.compute, toNet());
    t.write();
    vi.advanceTimersByTime(MEMO_KEEP_MS);
    expect(await remember("net end", t.compute, toNet())).not.toBe(first);
    expect(t.state.computed).toBe(2);
  });

  it("is read afresh at once after a person's press, and past it by a caller that asks for it fresh", async () => {
    const t = table();
    const first = await remember("net press", t.compute, toNet());
    t.write();
    vi.advanceTimersByTime(20_000);
    expect(await remember("net press", t.compute, toNet({ fresh: true }))).not.toBe(first);
    const second = await remember("net press", t.compute, toNet());
    t.write();
    notePress();
    expect(await remember("net press", t.compute, toNet())).not.toBe(second);
    expect(t.state.computed).toBe(3);
  });

  it("stands past its bucket within its net, and is worked out again behind the look where only the bucket passed", async () => {
    const t = table();
    const bucketed = toNet({ bucketMs: 10_000 });
    const first = await remember("net bucket", t.compute, bucketed);
    vi.advanceTimersByTime(12_000);
    expect(await remember("net bucket", t.compute, bucketed)).toBe(first);
    expect(t.state.computed).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state.computed).toBe(2);
  });

  it("never stands past a time it names afk reading something again", async () => {
    const t = table();
    const read = async () => {
      standUntil(Date.now() + 8_000);
      return await t.compute();
    };
    const first = await remember("net stand", read, toNet());
    t.write();
    vi.advanceTimersByTime(7_000);
    expect(await remember("net stand", read, toNet())).toBe(first);
    vi.advanceTimersByTime(1_000);
    expect(await remember("net stand", read, toNet())).not.toBe(first);
  });

  it("stands only its settle where it doesn't ask to stand to its net", async () => {
    const t = table();
    const first = await remember("net not asked", t.compute, opts());
    t.write();
    vi.advanceTimersByTime(20_000);
    expect(await remember("net not asked", t.compute, opts())).not.toBe(first);
  });
});

describe("the recompute armed inside a person's look", () => {
  it("runs outside that look's request, its note untouched (Verification standard 2.44)", async () => {
    // Real timers: a fake one runs its callback in the test's own context, so
    // only a real one carries the request note that armed it.
    vi.useRealTimers();
    const t = table();
    const seen: (RequestNote | undefined)[] = [];
    const read = async () => {
      seen.push(requestNote());
      return await t.compute();
    };
    const quick = opts({ settleMs: 50 });
    await remember("settle in a look", read, quick);
    t.write();
    const note: RequestNote = { source: "person", route: "GET /api/inbox", statements: 0, bytes: null };
    await withRequestNote(note, () => remember("settle in a look", read, quick));
    await vi.waitFor(() => expect(t.state.computed).toBe(2), { timeout: 2_000 });
    expect(seen).toEqual([undefined, undefined]);
    expect(note.statements).toBe(0);
  });
});

describe("the memo across two copies of its module", () => {
  it("is one memo, settled answers and recomputes included", async () => {
    const t = table();
    const first = await remember("settle copies", t.compute, opts());
    t.write();
    vi.resetModules();
    const copy = await import("./read-memo");
    expect(await copy.remember("settle copies", t.compute, opts())).toBe(first);
    // The copy armed the recompute on the one memo: a look in this copy arms none of its own.
    expect(await remember("settle copies", t.compute, opts())).toBe(first);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(t.state.computed).toBe(2);
  });
});
