import { describe, expect, it } from "vitest";
import {
  isRef,
  mentionsRef,
  normalizeTodoPrefix,
  parseRef,
  refHref,
  refPattern,
} from "./refs";

/* The prefix helpers exist because todo refs stopped being one global TODO-
   sequence (TODO-121). What they have to hold: a chosen prefix behaves like a
   built-in one everywhere a ref is read, and a prefix nobody chose behaves
   like the prose it is. */

describe("normalizeTodoPrefix", () => {
  it("uppercases and trims", () => {
    expect(normalizeTodoPrefix(" afk ")).toBe("AFK");
  });

  it("refuses anything the ref regex could not match", () => {
    // One letter would match ordinary prose; digits invite "H1-2024".
    expect(() => normalizeTodoPrefix("X")).toThrow(/2–8 letters/);
    expect(() => normalizeTodoPrefix("AFK2")).toThrow(/2–8 letters/);
    expect(() => normalizeTodoPrefix("TOOLONGPREFIX")).toThrow(/2–8 letters/);
    expect(() => normalizeTodoPrefix("A-B")).toThrow(/2–8 letters/);
    expect(() => normalizeTodoPrefix("")).toThrow(/2–8 letters/);
  });

  // Nothing is reserved any more: the kinds that owned BUG and TASK left with
  // the pivot to Client → Product → Todo, so there is no second kind for a
  // ref to be ambiguous with.
  it("accepts any prefix of the right shape, TODO included", () => {
    expect(normalizeTodoPrefix("todo")).toBe("TODO");
    expect(normalizeTodoPrefix("task")).toBe("TASK");
    expect(normalizeTodoPrefix("bug")).toBe("BUG");
  });
});

describe("refPattern", () => {
  const find = (text: string, prefixes: string[] = []) =>
    text.match(refPattern(prefixes)) ?? [];

  it("finds the default prefix with no list at all", () => {
    expect(find("blocked on TODO-203 and TODO-14")).toEqual(["TODO-203", "TODO-14"]);
  });

  it("finds a chosen prefix only once it is known", () => {
    expect(find("see AFK-1")).toEqual([]);
    expect(find("see AFK-1", ["AFK"])).toEqual(["AFK-1"]);
  });

  it("leaves ref-shaped prose alone", () => {
    // The whole reason the list is passed in rather than the shape matched.
    expect(find("UTF-8, ISO-8601 and COVID-19", ["AFK"])).toEqual([]);
  });

  it("is not confused by a chosen prefix that heads the default one", () => {
    // "TO" tried first fails on TODO-46's D and the alternation backtracks.
    expect(find("TODO-46 and TO-3", ["TO"])).toEqual(["TODO-46", "TO-3"]);
  });

  it("carries no lastIndex between calls", () => {
    const twice = () => "AFK-1".match(refPattern(["AFK"]))?.length;
    expect(twice()).toBe(1);
    expect(twice()).toBe(1);
  });
});

describe("parseRef and refHref", () => {
  it("resolves a chosen prefix to the todo resolver", () => {
    expect(parseRef("AFK-1", ["AFK"])).toEqual({ prefix: "AFK", number: 1 });
    expect(refHref("afk-1", ["AFK"])).toBe("/todos/AFK-1");
  });

  it("resolves refs minted under a rotated-away prefix for ever", () => {
    // The whole point of never rewriting a ref: TODO-121 still lands.
    expect(refHref("TODO-121", ["AFK"])).toBe("/todos/TODO-121");
  });

  it("gives an unchosen prefix no href, so prose renders as prose", () => {
    expect(parseRef("UTF-8")).toBeNull();
    expect(refHref("UTF-8")).toBeNull();
  });
});

describe("isRef", () => {
  it("is a shape check, so an unheard-of prefix still reaches the ref column", () => {
    expect(isRef("AFK-1")).toBe(true);
    expect(isRef("TASK-203")).toBe(true);
    expect(isRef("d7f3c1e2-0000-4000-8000-000000000000")).toBe(false);
    expect(isRef("not a ref")).toBe(false);
  });
});

/* The other direction of refPattern's rule: that finds any ref in prose, this
   asks whether one known ref is named. The store's mention queries narrow
   with a `%AFK-7%` LIKE and then decide with this, so everything the LIKE
   over-matches has to be refused here or a todo's references fill up with its
   own numeric neighbours. */
describe("mentionsRef", () => {
  it("finds a ref anywhere in prose, in either case", () => {
    expect(mentionsRef("Blocked on AFK-7 until it lands.", "AFK-7")).toBe(true);
    expect(mentionsRef("blocked on afk-7", "AFK-7")).toBe(true);
    expect(mentionsRef("AFK-7", "afk-7")).toBe(true);
    expect(mentionsRef("(AFK-7)", "AFK-7")).toBe(true);
  });

  it("refuses the neighbours a LIKE scan would hand it", () => {
    // This is the whole reason the boundary exists: %AFK-7% matches all three.
    expect(mentionsRef("AFK-70 is a different todo", "AFK-7")).toBe(false);
    expect(mentionsRef("AFK-71", "AFK-7")).toBe(false);
    expect(mentionsRef("AFK-7a", "AFK-7")).toBe(false);
    expect(mentionsRef("XAFK-7", "AFK-7")).toBe(false);
  });

  it("does not confuse one prefix for another", () => {
    expect(mentionsRef("TODO-7", "AFK-7")).toBe(false);
    expect(mentionsRef("GLOB-7", "AFK-7")).toBe(false);
  });

  it("says no when the text names no ref at all", () => {
    expect(mentionsRef("", "AFK-7")).toBe(false);
    expect(mentionsRef("nothing to see", "AFK-7")).toBe(false);
  });
});
