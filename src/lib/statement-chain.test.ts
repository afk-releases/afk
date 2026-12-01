import { describe, expect, it } from "vitest";
import { expectChain, longestChain, type Measure } from "./statement-budget";

/** A span on the count's own clock (AFK-3341). */
const span = (text: string, start: number, end: number) => ({ text, start, end });

const measured = (chain: string[]): Measure => ({ count: chain.length, statements: chain, chain, spawned: [], fetched: [], bytes: null });

describe("longestChain (AFK-3341)", () => {
  it("counts statements sent at once as one link", () => {
    expect(longestChain([span("a", 1, 4), span("b", 2, 5), span("c", 3, 6)])).toEqual(["a"]);
  });

  it("counts each statement that started after the one before it answered", () => {
    expect(longestChain([span("a", 1, 2), span("b", 3, 4), span("c", 5, 6)])).toEqual(["a", "b", "c"]);
  });

  it("takes the most links, greedy by end, where branches run side by side", () => {
    // a long statement beside a chain of two: the chain is the longer.
    expect(longestChain([span("long", 1, 8), span("x", 2, 3), span("y", 4, 5), span("z", 9, 10)])).toEqual(["x", "y", "z"]);
  });

  it("ends with a statement still running when the call returned", () => {
    expect(longestChain([span("a", 1, 2), span("b", 3, Infinity)])).toEqual(["a", "b"]);
  });
});

describe("expectChain (AFK-3341)", () => {
  it("passes a chain of the recorded length at every size", () => {
    expectChain("GET /x", [["N", measured(["a", "b"])], ["2N", measured(["a", "b"])]], 2);
  });

  it("fails a longer chain, naming its links and how to read one", () => {
    expect(() => expectChain("GET /x", [["N", measured(["a", "b"])], ["2N", measured(["a", "b", "c"])]], 2)).toThrow(
      /GET \/x's longest chain of statements at 2N is 3 long, and its recorded chain is 2\.\n.*waits for another statement's answer[\s\S]*1\. a\n  2\. b\n  3\. c\n[\s\S]*a link is real only where/,
    );
  });

  it("fails a shorter chain, saying to lower its number", () => {
    expect(() => expectChain("GET /x", [["N", measured(["a"])]], 2)).toThrow(/lower its chain to 1/);
  });
});
