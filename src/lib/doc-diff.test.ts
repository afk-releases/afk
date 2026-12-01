import { describe, expect, it } from "vitest";
import { changedStretch, diffParts as diffWithCut, DIFF_SHOWN, FOLD_KEEP } from "./doc-diff";

const diffParts = (a: string, b: string) => diffWithCut(a, b).parts;

describe("diffParts (AFK-1974)", () => {
  it("is nothing where the texts are the same", () => {
    expect(diffParts("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("folds the unchanged stretch between two changes, keeping its lines, under each hunk's heading", () => {
    const body = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    const a = ["# Title", "## Decision", "old words here", ...body, "## After", "six is old", ""].join("\n");
    const b = ["# Title", "## Decision", "new words here", ...body, "## After", "six is new", ""].join("\n");
    const parts = diffParts(a, b);
    expect(parts.map((p) => p.kind)).toEqual(["hunk", "fold", "hunk"]);
    const [first, fold, second] = parts as [Extract<(typeof parts)[0], { kind: "hunk" }>, { kind: "fold"; count: number; lines: string[] }, Extract<(typeof parts)[0], { kind: "hunk" }>];
    expect(first.heading).toBe("Decision");
    expect(first.lines.filter((l) => l.kind !== "same").map((l) => [l.kind, l.text])).toEqual([
      ["del", "old words here"],
      ["add", "new words here"],
    ]);
    // One line of context either side of a change, the rest folded and kept.
    expect(fold.lines).toEqual(body.slice(1));
    expect(fold.count).toBe(9);
    expect(second.heading).toBe("After");
    expect(second.lines.map((l) => l.text)).toEqual(["## After", "six is old", "six is new"]);
  });

  it("names the headings a hunk sits beneath, the last two, below the document's title", () => {
    const pad = Array.from({ length: 5 }, (_, i) => `p${i}`);
    const a = ["# T", "## Decision", "### Gates", ...pad, "x", ""].join("\n");
    const b = ["# T", "## Decision", "### Gates", ...pad, "y", ""].join("\n");
    const hunk = diffParts(a, b).find((p) => p.kind === "hunk" && p.lines.some((l) => l.kind === "add"));
    expect(hunk).toMatchObject({ heading: "Decision · Gates" });
  });

  it("marks the words a rewritten line changed, on both sides", () => {
    const [hunk] = diffParts("The cap is $100 a month.\n", "The cap is $150 a month.\n");
    if (hunk.kind !== "hunk") throw new Error("a hunk");
    const [del, add] = hunk.lines;
    expect(del.text.slice(...del.mark!)).toBe("100");
    expect(add.text.slice(...add.mark!)).toBe("150");
  });

  it("diffs a first version against nothing, every line added", () => {
    const [hunk] = diffParts("", "one\ntwo\n");
    expect(hunk).toEqual({ kind: "hunk", heading: null, lines: [{ kind: "add", text: "one" }, { kind: "add", text: "two" }] });
  });
});

describe("what a diff sends", () => {
  it("counts a fold too long to send, without its lines", () => {
    const long = Array.from({ length: 100 }, (_, i) => `${i} ${"x".repeat(FOLD_KEEP / 50)}`);
    const parts = diffParts(["start", ...long, "end", ""].join("\n"), ["START", ...long, "end", ""].join("\n"));
    const fold = parts.find((p) => p.kind === "fold");
    expect(fold).toEqual({ kind: "fold", count: 100 });
  });

  it("cuts a diff past DIFF_SHOWN characters and says so", () => {
    const line = "y".repeat(1000);
    const b = Array.from({ length: (DIFF_SHOWN / 1000) * 2 }, (_, i) => `${i}${line}`).join("\n");
    const { parts, cut } = diffWithCut("", b);
    expect(cut).toBe(true);
    const sent = parts.flatMap((p) => (p.kind === "hunk" ? p.lines : [])).reduce((n, l) => n + l.text.length, 0);
    expect(sent).toBeLessThanOrEqual(DIFF_SHOWN);
    expect(sent).toBeGreaterThan(DIFF_SHOWN - 1100);
  });
});

describe("changedStretch", () => {
  it("widens to whole words", () => {
    expect(changedStretch("each record a verdict", "each keeps a verdict")).toEqual({ a: [5, 11], b: [5, 10] });
  });

  it("is none where the lines share nothing at either end", () => {
    expect(changedStretch("abc", "xyz")).toBeNull();
  });
});
