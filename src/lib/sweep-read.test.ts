import { describe, expect, it } from "vitest";
import { ANSWER_CHARS, SENTENCE_CHARS, SENTENCES_PER_ITEM, sweepAnswer, type SweepWorld } from "./sweep-read";

/** How one `read_sweep` answer is bounded (AFK-10938): the reads behind it are `tools/sweep-read.test.ts`'s. */

const T = (m: number) => new Date(Date.UTC(2026, 10, 27, 0, m)).toISOString();

function world(over: Partial<SweepWorld>): SweepWorld {
  return { product: "Fixture", from: T(0), to: T(600), landings: [], hub: [], hubFrom: T(0), closed: [], lifts: [], docs: [], ...over };
}

describe("one answer", () => {
  it("lists at most SENTENCES_PER_ITEM sentences an item, says how many more, and cuts a long one", async () => {
    const docs = [{ id: "d1", title: "Doc", version: 3, content: [...Array.from({ length: SENTENCES_PER_ITEM + 5 }, (_, i) => `Line ${i} names AFK-1.`), `AFK-1 ${"x".repeat(SENTENCE_CHARS * 2)}`].join("\n") }];
    const a = await sweepAnswer(world({ docs, landings: [{ ref: "AFK-1", repoName: "app", landedSha: "abc", landedAt: T(1), paths: [], base: null, names: [] }] }));
    expect(a.landings[0].sentences).toHaveLength(SENTENCES_PER_ITEM);
    expect(a.landings[0].sentencesMore).toBe(6);
    expect(a.documents).toEqual({ d1: { title: "Doc", version: 3 } });
    // Read whole by its ref, the long one cut to SENTENCE_CHARS.
    const one = await sweepAnswer(world({ docs, ref: "AFK-1", landings: [{ ref: "AFK-1", repoName: "app", landedSha: "abc", landedAt: T(1), paths: [], base: null, names: [] }] }));
    expect(one.landings[0].sentences).toHaveLength(SENTENCES_PER_ITEM + 6);
    expect(one.landings[0].sentences.at(-1)!.text).toHaveLength(SENTENCE_CHARS);
    expect(one.landings[0].sentences.at(-1)!.text.endsWith("…")).toBe(true);
  });

  it("stops at a whole moment past ANSWER_CHARS, its `to` the last moment it holds, and says how to read on", async () => {
    // Two closings a minute, each about 150 characters: far past the bound.
    const closed = Array.from({ length: 1200 }, (_, i) => ({ ref: `AFK-${i}`, title: `A closed todo whose title runs to some length ${"y".repeat(60)}`, outcome: "done", closedAt: T(1 + Math.floor(i / 2)) }));
    // A delivery whose first lift comes before the cut and whose second after it: both go in with the first.
    const lift = (ref: string, at: string) => ({ ref, title: ref, wait: "todo" as const, at, target: "hub", commit: "c", deliveryId: "dl", deliveryVersion: "v", deliveredAt: T(0) });
    const a = await sweepAnswer(world({ closed, lifts: [lift("AFK-L1", T(1)), lift("AFK-L2", T(590))] }));
    expect(a.lifts[0].checks.map((c) => c.ref)).toEqual(["AFK-L1", "AFK-L2"]);
    expect(JSON.stringify(a).length).toBeLessThanOrEqual(ANSWER_CHARS);
    expect(a.closed.length).toBeLessThan(closed.length);
    expect(a.closed.length % 2).toBe(0);
    expect(a.to).toBe(a.closed.at(-1)!.closedAt);
    expect(a.cut).toContain(`since ${a.to}`);
    // Whole: nothing cut, `to` the read's own.
    const whole = await sweepAnswer(world({ closed: closed.slice(0, 4) }));
    expect(whole.cut).toBeUndefined();
    expect(whole.to).toBe(T(600));
  });

  it("groups lifts by the delivery that lifted them, and says where the hub's deliveries are read from", async () => {
    const lift = (ref: string, at: string, wait: "parked" | "todo") => ({ ref, title: ref, wait, at, target: "stg-hub", commit: "c", deliveryId: "dl", deliveryVersion: "v", deliveredAt: T(5) });
    const a = await sweepAnswer(world({ hubFrom: T(60), lifts: [lift("AFK-1", T(6), "parked"), lift("AFK-2", T(6), "todo")] }));
    expect(a.lifts).toEqual([{ deliveryId: "dl", target: "stg-hub", version: "v", deliveredAt: T(5), checks: [{ ref: "AFK-1", title: "AFK-1", wait: "parked", at: T(6) }, { ref: "AFK-2", title: "AFK-2", wait: "todo", at: T(6) }] }]);
    expect(a.hubFrom).toContain(T(60));
  });
});
