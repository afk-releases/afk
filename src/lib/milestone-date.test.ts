import { describe, expect, it } from "vitest";
import { milestoneDate, type DateInput, type DateNeed, type DateReads } from "./milestone-date";
import { causeWords, dateHead, dateWhy, yoursWords } from "./milestone-words";
import type { ListedTodo } from "./domain/todos";
import { outWords } from "./milestones";

/**
 * A milestone's date (AFK-3146): when the schedule finishes the milestone
 * todo itself, what of yours it counts on, and the need that keeps the
 * schedule from it where it never reaches it.
 */
const OURS = "ours";
const THEIRS = "theirs";

const need = (ref: string, over: Partial<DateNeed> = {}): DateNeed => ({ ref, productId: OURS, needs: [], out: null, outUnseen: null, inOrder: false, ask: false, yours: false, ...over });
const milestone = (walk: DateNeed[], over: Partial<DateInput> = {}): DateInput => ({ ref: "FIX-40", productId: OURS, out: null, inLane: true, walk, ...over });

/** The schedule's ends by ref; a ref it leaves out is never reached. */
function reads(ends: Record<string, string>, seen: string[] = [OURS, THEIRS]): DateReads {
  return {
    endOf: (ref) => ends[ref] ?? null,
    sees: (productId) => seen.includes(productId),
    nameOf: (productId) => (productId === THEIRS ? "Other" : "Fixture"),
  };
}

describe("a milestone's date", () => {
  it("is when the schedule finishes the milestone itself, not its last need", () => {
    const date = milestoneDate(milestone([need("FIX-1")]), 1700, reads({ "FIX-1": "2026-10-29T10:00:00.000Z", "FIX-40": "2026-10-29T15:00:00.000Z" }));
    expect(date).toEqual({ kind: "at", at: "2026-10-29T15:00:00.000Z", yours: null });
    expect(dateHead(date)).toMatch(/^Thu 29 Oct, \d\d:00$/);
  });

  it("counts on you for the first need of yours in its walk, and says how many more", () => {
    const walk = [need("FIX-1"), need("FIX-2", { ask: true, yours: true }), need("FIX-3", { yours: true })];
    const date = milestoneDate(milestone(walk), 1700, reads({ "FIX-1": "x", "FIX-3": "x", "FIX-40": "2026-10-29T15:00:00.000Z" }));
    expect(date).toMatchObject({ kind: "at", yours: { ref: "FIX-2", more: 1 } });
    if (date.kind === "at") expect(yoursWords(date.yours!)).toBe("Counts on you for FIX-2 and 1 more");
  });

  it("names a need of yours on a product the reader can't see as a todo on another product", () => {
    const date = milestoneDate(milestone([need("OTH-7", { productId: THEIRS, yours: true })]), 1700, reads({ "FIX-40": "2026-10-29T15:00:00.000Z" }, [OURS]));
    expect(date).toMatchObject({ kind: "at", yours: { ref: null, more: 0 } });
    if (date.kind === "at") expect(yoursWords(date.yours!)).toBe("Counts on you for a todo on another product");
  });

  it("says No date yet and names the need that is the cause, not the ones it holds up", () => {
    // FIX-2 is iced, and FIX-1 waits on it: FIX-2 is the cause. FIX-3, in no order, is another.
    const walk = [need("FIX-2", { out: "is iced" }), need("FIX-1", { needs: ["FIX-2"] }), need("FIX-3")];
    const date = milestoneDate(milestone(walk), 1700, reads({}));
    expect(date).toEqual({ kind: "none", why: { ref: "FIX-2", more: 1, itself: false, words: "is iced" } });
    if (date.kind === "none") expect(causeWords(date)).toBe("FIX-2 is iced, and 1 more");
    expect(dateHead(date)).toBe("No date yet");
  });

  it("says a need is in no order, or on another product outside this schedule, where nothing of its own says why", () => {
    expect(milestoneDate(milestone([need("FIX-3")]), 1700, reads({}))).toMatchObject({ why: { ref: "FIX-3", words: "is in no order" } });
    const theirs = need("OTH-7", { productId: THEIRS });
    expect(milestoneDate(milestone([theirs]), 1700, reads({}))).toMatchObject({ why: { ref: "OTH-7", words: "is on Other, outside this schedule" } });
    // Out of the reader's sight: neither the need nor its product is named.
    const cut = milestoneDate(milestone([theirs]), 1700, reads({}, [OURS]));
    expect(cut).toMatchObject({ why: { ref: null, words: "is outside this schedule" } });
    if (cut.kind === "none") expect(causeWords(cut)).toBe("a todo on another product is outside this schedule");
  });

  it("names no need where all it waits on is in an order the schedule never gets to the end of", () => {
    const walk = [need("FIX-2", { inOrder: true }), need("FIX-1", { needs: ["FIX-2"], inOrder: true })];
    expect(milestoneDate(milestone(walk), 1700, reads({}))).toEqual({
      kind: "none",
      why: { ref: "FIX-40", more: 0, itself: true, words: "is past where the schedule reaches" },
    });
  });

  it("tells a reader who can't see the cause's product nothing of why it is out", () => {
    const theirs = need("OTH-7", { productId: THEIRS, out: "waits on the secret prod-db-pass in Key Vault acme-kv", outUnseen: "is waiting" });
    const cut = milestoneDate(milestone([theirs]), 1700, reads({}, [OURS]));
    expect(cut).toEqual({ kind: "none", why: { ref: null, more: 0, itself: false, words: "is waiting" } });
    expect(JSON.stringify(cut)).not.toMatch(/prod-db-pass|acme-kv|OTH-7|Other/);
    // A reader who sees it is told the wait.
    expect(milestoneDate(milestone([theirs]), 1700, reads({}))).toMatchObject({ why: { ref: "OTH-7", words: "waits on the secret prod-db-pass in Key Vault acme-kv" } });
  });

  it("never names an ask as the cause: the schedule clears it after the median ask", () => {
    const walk = [need("FIX-9", { ask: true, yours: true }), need("FIX-3")];
    expect(milestoneDate(milestone(walk), 1700, reads({}))).toMatchObject({ why: { ref: "FIX-3", more: 0 } });
  });

  it("says it of the milestone itself where its own standing leaves it out", () => {
    const date = milestoneDate(milestone([need("FIX-1")], { out: "is stopped" }), 1700, reads({ "FIX-1": "x" }));
    expect(date).toEqual({ kind: "none", why: { ref: "FIX-40", more: 0, itself: true, words: "is stopped" } });
    if (date.kind === "none") expect(causeWords(date)).toBe("it is stopped");
  });

  it("gives no date and no cause where there is no pace yet", () => {
    const date = milestoneDate(milestone([]), 0, reads({ "FIX-40": "2026-10-29T15:00:00.000Z" }));
    expect(date).toEqual({ kind: "none", why: null });
    if (date.kind === "none") expect(causeWords(date)).toBe("no pace yet");
  });
});

describe("why a need is out, in a date's words", () => {
  const todo = (over: Partial<ListedTodo>) =>
    ({ state: "open", stoppedAt: null, icedAt: null, surfacesOn: null, awaits: null, ...over }) as ListedTodo;
  it("says the wait to a reader who sees it, and only that it waits to one who doesn't", () => {
    const written = todo({ awaits: { kind: "written", condition: "the acme-kv secret is rotated" } as ListedTodo["awaits"] });
    expect(outWords(written, false)).toBe("waits until the acme-kv secret is rotated");
    expect(outWords(written, false, true)).toBe("is waiting");
    expect(outWords(todo({ surfacesOn: "2026-11-02" }), false, true)).toBe("is waiting");
    expect(outWords(todo({ icedAt: "2026-10-27T00:00:00Z" }), false, true)).toBe("is iced");
    expect(outWords(todo({}), true, true)).toBe("waits for the readiness check");
    expect(outWords(todo({}), false)).toBeNull();
  });
});

describe("what the milestone's page says of its date", () => {
  const at = { kind: "at" as const, at: "2026-10-29T15:00:00.000Z", yours: null };
  it("says it is when the schedule finishes it, at the product's pace or last week's rate", () => {
    expect(dateWhy(at, { perDay: 1700, chosen: true })).toBe("That is when the schedule finishes it at $1,700 a day, this product's pace.");
    expect(dateWhy(at, { perDay: 160, chosen: false })).toBe("That is when the schedule finishes it at $160 a day, last week's rate.");
  });

  it("says why the schedule never reaches it, or that there's no pace", () => {
    const none = { kind: "none" as const, why: { ref: "FIX-12", more: 0, itself: false, words: "is iced" } };
    expect(dateWhy(none, { perDay: 1700, chosen: true })).toBe("The schedule never reaches it at $1,700 a day: FIX-12 is iced.");
    expect(dateWhy({ kind: "none", why: null }, { perDay: 0, chosen: false })).toBe("There's no pace yet, so the schedule gives it no date.");
  });
});
