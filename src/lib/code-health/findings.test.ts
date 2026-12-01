import { describe, expect, it } from "vitest";
import { baseLineOf, COMMON_LINE, describeFindings, JUDGE_FILES, MOVED_ROWS, duplicateLine, fileLine, findingHead, findingsOf, functionLine, NOTHING_FOUND, unreadLine, type Findings } from "./findings";
import type { FileRow, FunctionRow, Report } from "./report";

/** What a code-health reading finds, and the plan's words for it (AFK-10364, the words table of AFK-10351's plan). */

const fn = (over: Partial<FunctionRow> & Pick<FunctionRow, "side" | "path" | "name">): FunctionRow => ({
  line: 1,
  endLine: 10,
  lines: 10,
  complexity: 1,
  cognitive: 0,
  arguments: 0,
  nesting: 0,
  bumps: 0,
  conditionOperators: 0,
  returns: 1,
  isConstructor: false,
  digests: [],
  ...over,
});

const file = (over: Partial<FileRow> & Pick<FileRow, "side" | "path">): FileRow => ({
  language: "typescript",
  lines: 10,
  functions: 1,
  averageComplexity: 1,
  cognitive: 0,
  assertionRuns: [],
  ...over,
});

const report = (over: Partial<Report>): Report => ({ files: [], functions: [], unread: [], errors: [], duplicates: [], ...over });

describe("findingsOf", () => {
  it("holds a function to its limits by figure: new, made worse, no worse, and better", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "worse", complexity: 107 }),
        fn({ side: "head", path: "a.ts", name: "worse", line: 4, complexity: 109 }),
        fn({ side: "base", path: "a.ts", name: "same", complexity: 30, lines: 200 }),
        fn({ side: "head", path: "a.ts", name: "same", complexity: 30, lines: 201 }),
        fn({ side: "base", path: "a.ts", name: "better", complexity: 30 }),
        fn({ side: "head", path: "a.ts", name: "better", complexity: 20 }),
        fn({ side: "head", path: "a.ts", name: "fresh", line: 40, complexity: 14, lines: 96 }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts" }]);
    expect(f.functions.map(functionLine)).toEqual([
      "`a.ts:4` `worse`: complexity 107 → 109 (limit 8)",
      "`a.ts:1` `same`: 200 → 201 lines (limit 69)",
      "`a.ts:40` `fresh`: new, complexity 14 (limit 8), 96 lines (limit 69)",
    ]);
    // No hunks given, so every line counts as written: each of the four is new or changed, and `better`, still past its limit, is the one left no worse with no finding.
    expect(f.read).toEqual({ files: 1, functions: 4, newOrChanged: 4, alreadyPast: 1 });
  });

  it("takes each language's own limit, a constructor's arguments apart, and leaves a figure lizard couldn't read alone", async () => {
    const r = report({
      files: [file({ side: "head", path: "a.go", language: "go" }), file({ side: "head", path: "b.rb", language: "ruby" })],
      functions: [
        fn({ side: "head", path: "a.go", name: "Long", lines: 79 }),
        fn({ side: "head", path: "a.go", name: "Longer", lines: 80 }),
        fn({ side: "head", path: "a.go", name: "New", arguments: 5, isConstructor: true }),
        fn({ side: "head", path: "a.go", name: "Make", arguments: 5 }),
        fn({ side: "head", path: "b.rb", name: "flat", nesting: null, bumps: null, conditionOperators: null }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.go", was: null }, { path: "b.rb", was: null }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.go:1` `Longer`: new, 80 lines (limit 79)", "`a.go:1` `Make`: new, 5 arguments (limit 4)"]);
  });

  it("follows a rename, pairs an anonymous function by where the diff puts it, never by its order, and a function moved between changed files by its name", async () => {
    const r = report({
      files: [file({ side: "base", path: "old.ts" }), file({ side: "head", path: "new.ts" }), file({ side: "base", path: "from.ts" }), file({ side: "head", path: "to.ts" })],
      functions: [
        fn({ side: "base", path: "old.ts", name: "(anonymous)", line: 1, complexity: 20 }),
        fn({ side: "base", path: "old.ts", name: "(anonymous)", line: 20, complexity: 9 }),
        fn({ side: "head", path: "new.ts", name: "(anonymous)", line: 1, complexity: 20 }),
        // Added above the second, in lines 5 to 14: new, never paired with the base's second.
        fn({ side: "head", path: "new.ts", name: "(anonymous)", line: 5, complexity: 3 }),
        fn({ side: "head", path: "new.ts", name: "(anonymous)", line: 30, complexity: 12 }),
        fn({ side: "base", path: "from.ts", name: "travels", complexity: 15 }),
        fn({ side: "head", path: "to.ts", name: "travels", complexity: 15 }),
      ],
    });
    // to.ts is new, and from.ts went or changed: the function moved keeps its name.
    const f = await findingsOf(r, "change", [{ path: "new.ts", was: "old.ts", hunks: [{ base: 4, baseLines: 0, head: 5, headLines: 10 }] }, { path: "to.ts", was: null }]);
    expect(f.functions.map(functionLine)).toEqual(["`new.ts:30` an anonymous function: complexity 9 → 12 (limit 8)"]);
  });

  it("pairs a function whose first line the change wrote with the one of its name the base had in that hunk", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "(anonymous)", line: 10, complexity: 9 }),
        fn({ side: "head", path: "a.ts", name: "(anonymous)", line: 10, complexity: 9 }),
      ],
    });
    expect((await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 10, baseLines: 1, head: 10, headLines: 1 }] }])).functions).toEqual([]);
    expect(baseLineOf([{ base: 10, baseLines: 0, head: 11, headLines: 3 }, { base: 20, baseLines: 2, head: 23, headLines: 0 }], 30)).toEqual({ line: 29 });
    expect(baseLineOf([{ base: 10, baseLines: 0, head: 11, headLines: 3 }], 12)).toEqual({ hunk: { base: 10, baseLines: 0, head: 11, headLines: 3 } });
    expect(baseLineOf([{ base: 10, baseLines: 0, head: 11, headLines: 3 }], 10)).toEqual({ line: 10 });
  });

  it("pairs a renamed function, and a body split out of a function still there, with where its lines were, and leaves one with similar but different lines new (AFK-10594)", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "placeEpic", complexity: 30, digests: ["a", "b", "c", "d", "e", "f"] }),
        fn({ side: "base", path: "a.ts", name: "readEntries", line: 20, complexity: 12, digests: ["p", "q", "r", "s", "t", "u"] }),
        // placeEpic keeps its name and calls what it split out; readEntries is renamed.
        fn({ side: "head", path: "a.ts", name: "placeEpic", complexity: 2, digests: ["a", "call"] }),
        fn({ side: "head", path: "a.ts", name: "placeByManager", line: 10, complexity: 31, digests: ["b", "c", "d", "e", "f", "g"] }),
        fn({ side: "head", path: "a.ts", name: "renderEntries", line: 20, complexity: 12, digests: ["p", "q", "r", "s", "t", "u"] }),
        // Two of its six lines are readEntries': short of two thirds, so new.
        fn({ side: "head", path: "a.ts", name: "fresh", line: 40, complexity: 9, digests: ["p", "q", "v", "w", "x", "y"] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 2, baseLines: 30, head: 2, headLines: 50 }] }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:10` `placeByManager`: complexity 30 → 31 (limit 8)", "`a.ts:40` `fresh`: new, complexity 9 (limit 8)"]);
  });

  it("pairs a body moved to another changed file with the base function holding the most of its lines, then the nearest its size", async () => {
    const r = report({
      files: [file({ side: "base", path: "from.ts" }), file({ side: "head", path: "from.ts" }), file({ side: "head", path: "to.ts" })],
      functions: [
        fn({ side: "base", path: "from.ts", name: "large", complexity: 40, digests: ["a", "b", "c", "x1", "x2", "x3", "x4", "x5", "x6"] }),
        fn({ side: "base", path: "from.ts", name: "(anonymous)", line: 30, complexity: 10, digests: ["a", "b", "c", "y"] }),
        fn({ side: "base", path: "from.ts", name: "partly", line: 40, complexity: 50, digests: ["a", "b"] }),
        fn({ side: "head", path: "from.ts", name: "large", complexity: 40, digests: ["a", "b", "c", "x1", "x2", "x3", "x4", "x5", "x6"] }),
        fn({ side: "head", path: "to.ts", name: "moved", complexity: 11, digests: ["a", "b", "c"] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "from.ts", was: "from.ts", hunks: [{ base: 30, baseLines: 20, head: 30, headLines: 0 }] }, { path: "to.ts", was: null }]);
    expect(f.functions.map(functionLine)).toEqual(["`to.ts:1` `moved`: complexity 10 → 11 (limit 8)"]);
  });

  it("finds no partner by a line most base functions hold, though it counts towards a share", async () => {
    const many = Array.from({ length: COMMON_LINE + 1 }, (_, i) => fn({ side: "base", path: "a.ts", name: `other${i}`, line: 100 + i, digests: ["return null;", `own${i}`] }));
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        ...many,
        fn({ side: "base", path: "a.ts", name: "was", line: 1, complexity: 9, digests: ["return null;", "x", "y"] }),
        fn({ side: "head", path: "a.ts", name: "is", line: 1, complexity: 9, digests: ["return null;", "x", "y"] }),
        fn({ side: "head", path: "a.ts", name: "common", line: 50, complexity: 9, digests: ["return null;", "return null;"] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 1, baseLines: 200, head: 1, headLines: 200 }] }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:50` `common`: new, complexity 9 (limit 8)"]);
  });

  it("pairs by lines only where a change's reading gave them, so a function with none stays new", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [fn({ side: "base", path: "a.ts", name: "old", complexity: 9 }), fn({ side: "head", path: "a.ts", name: "renamed", complexity: 9 })],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 1, baseLines: 10, head: 1, headLines: 10 }] }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:1` `renamed`: new, complexity 9 (limit 8)"]);
  });

  it("holds a file's average complexity and assertion blocks, and a new file's lines and complexity alone", async () => {
    const r = report({
      files: [
        file({ side: "base", path: "a.ts", averageComplexity: 3.14, lines: 5000, cognitive: 400 }),
        file({ side: "head", path: "a.ts", averageComplexity: 4.6, lines: 5100, cognitive: 410 }),
        file({ side: "head", path: "b.test.ts", lines: 1200, cognitive: 60, assertionRuns: [4, 5, 6, 7, 3] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts" }, { path: "b.test.ts", was: null }]);
    expect(f.files.map(fileLine)).toEqual([
      "`a.ts`: average complexity 3.1 → 4.6 (limit 3.9)",
      "`b.test.ts`: new, 4 assertion blocks (limit 3), 1,200 file lines (limit 999), file complexity 60 (limit 49)",
    ]);
  });

  it("reads a repo whole with no before, and no limit held only in a new file", async () => {
    const r = report({
      files: [file({ side: "head", path: "a.ts", lines: 5000, cognitive: 400, averageComplexity: 5 })],
      functions: [fn({ side: "head", path: "a.ts", name: "big", complexity: 30 })],
    });
    const f = await findingsOf(r, "whole");
    expect(f.files.map(fileLine)).toEqual(["`a.ts`: average complexity 5.0 (limit 3.9)"]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:1` `big`: complexity 30 (limit 8)"]);
  });

  it("lists the duplicated blocks the head adds, not one the base had, and only those past the limit", async () => {
    const d = (side: "base" | "head", group: number, path: string, line: number, endLine: number, digest: string) => ({ side, group, path, line, endLine, digest });
    const r = report({
      duplicates: [
        d("base", 0, "a.ts", 1, 12, "x"),
        d("base", 0, "a.ts", 20, 31, "y"),
        d("head", 0, "a.ts", 1, 12, "x"),
        d("head", 0, "a.ts", 20, 31, "y"),
        d("head", 1, "a.ts", 40, 60, "p"),
        d("head", 1, "b.ts", 44, 64, "q"),
        d("head", 2, "a.ts", 70, 75, "s"),
        d("head", 2, "b.ts", 1, 6, "t"),
      ],
    });
    expect((await findingsOf(r, "change")).duplicates.map(duplicateLine)).toEqual(["`a.ts:40-60` repeats `b.ts:44-64`, 21 lines"]);
  });

  it("counts a copy added to a group the base had, never the group again where its lines only moved, and no block overlapping its own copy", async () => {
    const d = (side: "base" | "head", group: number, path: string, line: number, endLine: number, digest: string) => ({ side, group, path, line, endLine, digest });
    const moved = report({ duplicates: [d("base", 0, "a.ts", 1, 12, "x"), d("base", 0, "a.ts", 20, 31, "x"), d("head", 3, "a.ts", 5, 16, "x"), d("head", 3, "a.ts", 24, 35, "x")] });
    expect((await findingsOf(moved, "change")).duplicates).toEqual([]);
    const third = report({ duplicates: [d("base", 0, "a.ts", 1, 12, "x"), d("base", 0, "a.ts", 20, 31, "x"), d("head", 0, "a.ts", 1, 12, "x"), d("head", 0, "a.ts", 20, 31, "x"), d("head", 0, "b.ts", 1, 12, "x")] });
    expect((await findingsOf(third, "change")).duplicates.map(duplicateLine)).toEqual(["`a.ts:1-12` repeats `a.ts:20-31` and `b.ts:1-12`, 12 lines"]);
    const table = report({ duplicates: [d("head", 0, "t.ts", 14, 24, "r"), d("head", 0, "t.ts", 20, 30, "s")] });
    expect((await findingsOf(table, "change")).duplicates).toEqual([]);
  });
});

describe("judging a large report", () => {
  it("lets the server's thread go as it judges files past a slice", async () => {
    const paths = Array.from({ length: JUDGE_FILES * 2 }, (_, i) => `f${i}.ts`);
    const r = report({ files: paths.map((path) => file({ side: "head", path })), functions: paths.map((path) => fn({ side: "head", path, name: "f" })) });
    let n = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      n++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const f = await findingsOf(r, "whole");
    done = true;
    expect(f.read.files).toBe(JUDGE_FILES * 2);
    expect(n).toBeGreaterThan(0);
  });
});

describe("pairing many moved functions", () => {
  it("lets the server's thread go as it indexes and looks up functions by their lines past a slice", async () => {
    // One file at each side, so only the pairing by lines can let the thread go.
    const n = MOVED_ROWS * 2;
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        ...Array.from({ length: n }, (_, i) => fn({ side: "base", path: "a.ts", name: `old${i}`, line: i, complexity: 9, digests: [`l${i}`, `m${i}`] })),
        ...Array.from({ length: n }, (_, i) => fn({ side: "head", path: "a.ts", name: `new${i}`, line: i, complexity: 9, digests: [`l${i}`, `m${i}`] })),
      ],
    });
    let turns = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 1, baseLines: n, head: 1, headLines: n }] }]);
    done = true;
    expect(f.functions).toEqual([]);
    expect(turns).toBeGreaterThan(0);
  });
});

describe("the new or changed functions a change lands (AFK-11276)", () => {
  const lines = (tag: string, n = 6) => Array.from({ length: n }, (_, i) => `${tag}${i}`);

  it("counts a new function, one a hunk writes a line of, and one with a finding, and leaves out one no hunk writes and one moved whole", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "edited", line: 1, endLine: 10, digests: lines("e") }),
        fn({ side: "head", path: "a.ts", name: "edited", line: 1, endLine: 10, digests: [...lines("e", 5), "changed"] }),
        fn({ side: "base", path: "a.ts", name: "untouched", line: 20, endLine: 29, digests: lines("u") }),
        fn({ side: "head", path: "a.ts", name: "untouched", line: 20, endLine: 29, digests: lines("u") }),
        // Moved from line 40 to line 60: the diff writes every line, and every line is its pair's.
        fn({ side: "base", path: "a.ts", name: "moved", line: 40, endLine: 45, digests: lines("m") }),
        fn({ side: "head", path: "a.ts", name: "moved", line: 60, endLine: 65, digests: lines("m") }),
        fn({ side: "head", path: "a.ts", name: "fresh", line: 70, endLine: 75, digests: lines("f") }),
      ],
    });
    const hunks = [
      { base: 5, baseLines: 1, head: 5, headLines: 1 },
      { base: 40, baseLines: 6, head: 39, headLines: 0 },
      { base: 59, baseLines: 0, head: 54, headLines: 12 },
      { base: 59, baseLines: 0, head: 66, headLines: 10 },
    ];
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks }]);
    expect(f.functions).toEqual([]);
    expect(f.read).toEqual({ files: 1, functions: 4, newOrChanged: 2, alreadyPast: 0 });
  });

  it("counts a function whose only edit deletes lines inside it, and not one a deletion just after it or before it leaves alone", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "trimmed", line: 1, endLine: 12, digests: lines("t", 8) }),
        fn({ side: "head", path: "a.ts", name: "trimmed", line: 1, endLine: 10, digests: lines("t", 6) }),
        fn({ side: "base", path: "a.ts", name: "after", line: 20, endLine: 25, digests: lines("a") }),
        fn({ side: "head", path: "a.ts", name: "after", line: 18, endLine: 23, digests: lines("a") }),
        fn({ side: "base", path: "a.ts", name: "before", line: 30, endLine: 35, digests: lines("b") }),
        fn({ side: "head", path: "a.ts", name: "before", line: 26, endLine: 31, digests: lines("b") }),
      ],
    });
    // Lines 5-6 of trimmed go (head 4, the line before them); lines 27-28 go after after's last line (head 23), so before moves up 4 untouched.
    const hunks = [
      { base: 5, baseLines: 2, head: 4, headLines: 0 },
      { base: 26, baseLines: 2, head: 23, headLines: 0 },
    ];
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks }]);
    expect(f.read).toEqual({ files: 1, functions: 3, newOrChanged: 1, alreadyPast: 0 });
  });

  it("counts a function with a finding whatever its hunks say, and a function moved whole into a new file with a line changed", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" }), file({ side: "base", path: "gone.ts" }), file({ side: "head", path: "to.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "worse", complexity: 8, digests: lines("w") }),
        fn({ side: "head", path: "a.ts", name: "worse", complexity: 9, digests: lines("w") }),
        fn({ side: "base", path: "gone.ts", name: "whole", digests: lines("h") }),
        fn({ side: "head", path: "to.ts", name: "whole", digests: lines("h") }),
        fn({ side: "base", path: "gone.ts", name: "edited", line: 20, digests: lines("d") }),
        fn({ side: "head", path: "to.ts", name: "edited", line: 20, digests: [...lines("d", 5), "new line"] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [] }, { path: "to.ts", was: null }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:1` `worse`: complexity 8 → 9 (limit 8)"]);
    expect(f.read).toEqual({ files: 2, functions: 3, newOrChanged: 2, alreadyPast: 0 });
  });

  it("counts a function already past a limit that the change left no worse, unless another figure is a finding", async () => {
    const r = report({
      files: [file({ side: "base", path: "a.ts" }), file({ side: "head", path: "a.ts" })],
      functions: [
        fn({ side: "base", path: "a.ts", name: "old", complexity: 30, digests: lines("o") }),
        fn({ side: "head", path: "a.ts", name: "old", complexity: 29, digests: [...lines("o", 5), "fix"] }),
        fn({ side: "base", path: "a.ts", name: "mixed", line: 20, complexity: 30, lines: 60, digests: lines("x") }),
        fn({ side: "head", path: "a.ts", name: "mixed", line: 20, complexity: 30, lines: 80, digests: [...lines("x"), "more"] }),
      ],
    });
    const f = await findingsOf(r, "change", [{ path: "a.ts", was: "a.ts", hunks: [{ base: 5, baseLines: 1, head: 5, headLines: 1 }, { base: 25, baseLines: 0, head: 26, headLines: 20 }] }]);
    expect(f.functions.map(functionLine)).toEqual(["`a.ts:20` `mixed`: 60 → 80 lines (limit 69)"]);
    expect(f.read).toEqual({ files: 1, functions: 2, newOrChanged: 2, alreadyPast: 1 });
  });

  it("leaves out a file the reading doesn't read, and counts nothing on a repo read whole", async () => {
    const r = report({
      files: [file({ side: "head", path: "a.ts" })],
      functions: [fn({ side: "head", path: "a.ts", name: "fresh", complexity: 20 })],
      unread: [{ side: "head", path: "run.sh" }],
    });
    const change = await findingsOf(r, "change", [{ path: "a.ts", was: null }, { path: "run.sh", was: null }]);
    expect(change.read).toEqual({ files: 1, functions: 1, newOrChanged: 1, alreadyPast: 0 });
    expect(change.unread).toEqual([{ path: "run.sh", why: null }]);
    expect((await findingsOf(r, "whole")).read).toEqual({ files: 1, functions: 1, newOrChanged: 0, alreadyPast: 0 });
  });
});

describe("the finding's words", () => {
  const empty: Findings = { mode: "change", functions: [], files: [], duplicates: [], read: { files: 2, functions: 9, newOrChanged: 0, alreadyPast: 0 }, unread: [] };

  it("reads clean in the words a clean reading is counted by, and never where a file went unread", async () => {
    expect(findingHead(empty)).toBe(NOTHING_FOUND);
    expect(NOTHING_FOUND.startsWith("nothing found")).toBe(true);
    const unread = { ...empty, unread: [{ path: "run.sh", why: null }] };
    expect(findingHead(unread)).toBe("no function taken past a Code health limit in the files read, and 1 file not read:");
    expect(unreadLine(unread.unread[0], "change")).toBe("`run.sh`: changed, and not read (the reading doesn't measure this language)");
  });

  it("counts functions, files and duplicated blocks in the head, each only where it isn't nought, and caps the lines with what is left", async () => {
    const f: Findings = {
      ...empty,
      functions: Array.from({ length: 3 }, (_, i) => ({ path: "a.ts", line: i, name: `f${i}`, isNew: true, figures: [{ key: "complexity" as const, before: null, after: 9, limit: 8 }] })),
      duplicates: [{ blocks: [{ path: "a.ts", line: 1, endLine: 20 }, { path: "b.ts", line: 5, endLine: 24 }, { path: "c.ts", line: 1, endLine: 20 }], lines: 20 }],
    };
    expect(findingHead(f)).toBe("3 functions past a Code health limit, and 1 duplicated block, for the reviewers to weigh:");
    expect(describeFindings(f, 2).split("\n")).toEqual([
      "3 functions past a Code health limit, and 1 duplicated block, for the reviewers to weigh:",
      "`a.ts:0` `f0`: new, complexity 9 (limit 8)",
      "`a.ts:1` `f1`: new, complexity 9 (limit 8)",
      "and 2 more",
    ]);
    expect(duplicateLine(f.duplicates[0])).toBe("`a.ts:1-20` repeats `b.ts:5-24` and `c.ts:1-20`, 20 lines");
  });
});
