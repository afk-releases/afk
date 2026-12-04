import { describe, expect, it } from "vitest";
import { NOTHING_FOUND, type Findings, type FunctionFinding } from "./findings";
import { endedWords, explains, passagesOf, readingOutcome, readingsOf, recordedWords, REFUSED_LINES, unexplained, unexplainedRefusal } from "./record";

/**
 * A code-health reading as afk records it (AFK-10365): which commit message
 * explains a finding, the words a run keeps with their head always whole,
 * and the counts and states its run ends with.
 */

const fn = (path: string, name: string, line = 1): FunctionFinding => ({ path, line, name, isNew: true, figures: [{ key: "complexity", before: null, after: 14, limit: 9 }] });
const findings = (over: Partial<Findings> = {}): Findings => ({ mode: "change", functions: [], files: [], duplicates: [], read: { files: 1, functions: 4, newOrChanged: 3, alreadyPast: 1 }, unread: [], ...over });

describe("what explains a finding (AFK-10351's rule)", () => {
  it("is one passage naming a function's path, its name and each limit it is past, each whole", () => {
    const f = fn("src/parse.ts", "dispatch");
    expect(explains("src/parse.ts's dispatch is past its complexity limit: a parser's dispatch, one branch a token.", { fn: f })).toBe(true);
    expect(explains("`src/parse.ts:12` `dispatch` stays whole past complexity.", { fn: f })).toBe(true);
    // Its path alone, its name alone, or either inside a longer word never does.
    expect(explains("src/parse.ts is long, past complexity.", { fn: f })).toBe(false);
    expect(explains("dispatch is a table, past complexity.", { fn: f })).toBe(false);
    expect(explains("lib/src/parse.tsx's redispatch is a table, past complexity.", { fn: f })).toBe(false);
  });

  it("never counts a body that only describes the change, naming the function without its limit or with it in another paragraph (AFK-11679)", () => {
    const f = fn("src/activity-wire.ts", "cardOnWire");
    // AFK-8801's form: the body names what the change adds, and no limit.
    expect(explains("The route then sends each card through cardOnWire (src/activity-wire.ts).", { fn: f })).toBe(false);
    // AFK-11146's form: a Code health paragraph beside it names the limit, for another function.
    expect(explains("The sweep adds cardOnWire in src/activity-wire.ts.\n\nCode health: src/activity-wire.ts's readWire stays past complexity, a table.", { fn: f })).toBe(false);
    // A list item is a passage of its own, even with no blank line before it.
    expect(explains("Code health:\n- cardOnWire in src/activity-wire.ts is the route's\n- readWire is past complexity", { fn: f })).toBe(false);
    expect(explains("Code health:\n- src/activity-wire.ts's cardOnWire stays past complexity:\n  one branch a card kind.", { fn: f })).toBe(true);
    // A limit's name may open a sentence, and cross the body's wrap.
    expect(explains("src/activity-wire.ts's cardOnWire is one table. Complexity is its rows'.", { fn: f })).toBe(true);
    const g: FunctionFinding = { ...f, figures: [{ key: "cognitiveComplexity", before: null, after: 20, limit: 15 }] };
    expect(explains("src/activity-wire.ts's cardOnWire keeps its cognitive\ncomplexity: a table.", { fn: g })).toBe(true);
  });

  it("asks a function past several limits to name each in the passage", () => {
    const f: FunctionFinding = { ...fn("src/a.ts", "walk"), figures: [{ key: "complexity", before: null, after: 14, limit: 9 }, { key: "nesting", before: null, after: 6, limit: 4 }] };
    expect(explains("src/a.ts's walk stays past complexity, a tree walk.", { fn: f })).toBe(false);
    expect(explains("src/a.ts's walk stays past complexity and nesting, a tree walk.", { fn: f })).toBe(true);
  });

  it("cuts a message into its paragraphs and list items", () => {
    expect(passagesOf("Subject\n\nOne\nparagraph.\n\n- an item\n  run on\n* another\n1. a third\n\n")).toEqual(["Subject", "One\nparagraph.", "- an item\n  run on", "* another", "1. a third"]);
  });

  it("never explains an anonymous function, since naming it is the fix", () => {
    expect(explains("src/a.ts (anonymous) is a table.", { fn: fn("src/a.ts", "(anonymous)") })).toBe(false);
  });

  it("explains a file where one message names its path and every limit it is past, and a duplicated block by a path of its group and its limit's name", () => {
    const file = { path: "src/a.ts", isNew: false, figures: [{ key: "averageComplexity" as const, before: 3, after: 5, limit: 4 }] };
    expect(explains("src/a.ts: its average complexity is a parser's", { file })).toBe(true);
    expect(explains("src/a.ts is a parser", { file })).toBe(false);
    const duplicate = { blocks: [{ path: "src/a.ts", line: 1, endLine: 30 }, { path: "src/b.ts", line: 4, endLine: 33 }], lines: 30 };
    expect(explains("src/b.ts repeats the table on purpose: duplicated lines kept", { duplicate })).toBe(true);
    expect(explains("src/b.ts repeats the table on purpose", { duplicate })).toBe(false);
  });

  it("reads a file's and a duplicated block's limit names across a wrap and in any case, as a function's (AFK-12358)", () => {
    const file = { path: "src/a.ts", isNew: false, figures: [{ key: "averageComplexity" as const, before: 3, after: 5, limit: 4 }, { key: "fileComplexity" as const, before: 40, after: 53, limit: 50 }] };
    expect(explains("- src/a.ts stays past its average complexity and file\n  complexity: one parser.", { file })).toBe(true);
    expect(explains("src/a.ts: Average complexity and File Complexity are a parser's.", { file })).toBe(true);
    expect(explains("src/a.ts: its average complexity is a parser's.", { file })).toBe(false);
    const duplicate = { blocks: [{ path: "src/a.ts", line: 1, endLine: 30 }, { path: "src/b.ts", line: 4, endLine: 33 }], lines: 30 };
    expect(explains("src/b.ts repeats the table on purpose, its duplicated\nlines kept.", { duplicate })).toBe(true);
    expect(explains("src/b.ts repeats the table on purpose. Duplicated lines kept.", { duplicate })).toBe(true);
  });

  it("leaves unexplained what no message among the branch's explains", () => {
    const f = findings({ functions: [fn("a.ts", "a"), fn("b.ts", "b")] });
    expect(unexplained(f, ["Change a", "a.ts's a is a table past complexity"]).functions.map((x) => x.name)).toEqual(["b"]);
  });
});

describe("the words a run keeps", () => {
  it("are nothing found, word for word, where it read everything and found nothing", () => {
    expect(recordedWords(findings())).toBe(NOTHING_FOUND);
  });

  it("cut a long finding's lines with `and N more` last, so the head and the count survive within the cap", () => {
    const f = findings({ functions: Array.from({ length: 400 }, (_, i) => fn(`src/a-long-path-to-a-file-${i}.ts`, `function${i}`, i + 1)) });
    const words = recordedWords(f, 4_000);
    expect(words.length).toBeLessThanOrEqual(4_000);
    const lines = words.split("\n");
    expect(lines[0]).toBe("400 functions past a Code health limit, for the reviewers to weigh:");
    expect(lines.at(-1)).toBe(`and ${400 - (lines.length - 2)} more`);
  });
});

describe("a run's end", () => {
  it("passes a finished reading, with its counts as readings", () => {
    const f = findings({ functions: [fn("a.ts", "a"), fn("b.ts", "b")], unread: [{ path: "x.zig", why: null }] });
    const o = readingOutcome({ findings: f, head: "h", base: "b" }, ["a.ts's a is a table past complexity"]);
    expect(o).toMatchObject({ name: "code-health", state: "passed" });
    expect(JSON.parse((o.readings as { text: string }).text).readings.map((r: { name: string; value: number }) => [r.name, r.value])).toEqual([
      ["functions read", 4],
      ["functions with a smell", 2],
      ["functions a commit body explains", 1],
      ["files past a limit", 0],
      ["duplicated blocks", 0],
      ["files not read", 1],
      ["functions new or changed", 3],
      ["functions new or changed, already past a limit and no worse", 1],
    ]);
    expect(readingsOf(f, [])).toContain('"functions a commit body explains","value":0');
  });

  it("ends one that didn't finish as its pod did where it timed out or was interrupted, otherwise as could not run, keeping no counts", () => {
    expect(readingOutcome({ failed: "the code-health reading timed out before it finished:\n…", ended: "timed_out" }, [])).toMatchObject({ state: "timed_out", readings: { missing: "the code-health reading timed out before it finished:" } });
    expect(readingOutcome({ failed: "x", ended: "interrupted" }, []).state).toBe("interrupted");
    expect(readingOutcome({ failed: "x", ended: "failed" }, []).state).toBe("error");
    expect(readingOutcome({ failed: "the hub couldn't build the reading's tree: no" }, []).state).toBe("error");
  });

  it("says how one ended on one line, after the reading's own name", () => {
    expect(endedWords("the code-health reading timed out before it finished:\n[afk] timed out")).toBe("timed out before it finished: [afk] timed out");
    expect(endedWords("the code-health reading couldn't run:\nthe cell agent didn't answer")).toBe("couldn't run: the cell agent didn't answer");
    expect(endedWords("the cell went away")).toBe("couldn't run: the cell went away");
  });
});

describe("the refusal before the round (AFK-10366)", () => {
  it("leaves on a finished run each kind no message explains, with their lines and no file it couldn't read", () => {
    const duplicate = { blocks: [{ path: "a.ts", line: 1, endLine: 30 }, { path: "b.ts", line: 4, endLine: 33 }], lines: 30 };
    const file = { path: "a.ts", isNew: false, figures: [{ key: "averageComplexity" as const, before: 3, after: 5, limit: 4 }] };
    const f = findings({ functions: [fn("a.ts", "a"), fn("b.ts", "b")], files: [file], duplicates: [duplicate], unread: [{ path: "x.cob", why: null }] });
    const out = readingOutcome({ findings: f, head: "h", base: "b" }, ["b.ts's b is a parser's dispatch, past complexity"]);
    expect(out.unexplained).toEqual({ functions: 1, files: 1, duplicates: 1, lines: ["`a.ts`: average complexity 3.0 → 5.0 (limit 4.0)", "`a.ts:1` `a`: new, complexity 14 (limit 9)", "`a.ts:1-30` repeats `b.ts:4-33`, 30 lines"] });
    expect(readingOutcome({ failed: "the code-health reading couldn't run" }, []).unexplained).toBeUndefined();
  });

  it("counts each kind only where it isn't nought, in the plan's words, and caps its lines with what is left", () => {
    const head = (found: string) =>
      `afk's code-health reading found ${found} in this branch past a Code health limit that no commit body explains. No Verify was asked for. Split each function, or, where its shape is inherent, name it in a commit body with why, for your Verify to judge: a function by its file and name and the name of each limit it is past, in one paragraph or list item, a file by its path and the limit's name, a duplicated block by a path in its group and "duplicated lines". Push again and ask for your Verify again. The reading said:`;
    expect(unexplainedRefusal({ functions: 2, files: 1, duplicates: 3, lines: ["x"] })).toBe(`${head("2 functions, 1 file and 3 duplicated blocks")}\nx`);
    expect(unexplainedRefusal({ functions: 0, files: 2, duplicates: 1, lines: ["x"] })).toBe(`${head("2 files and 1 duplicated block")}\nx`);
    expect(unexplainedRefusal({ functions: 1, files: 0, duplicates: 0, lines: ["x"] })).toBe(`${head("1 function")}\nx`);
    const many = unexplainedRefusal({ functions: REFUSED_LINES + 5, files: 0, duplicates: 0, lines: Array.from({ length: REFUSED_LINES + 5 }, (_, i) => `l${i}`) }).split("\n");
    expect(many).toHaveLength(REFUSED_LINES + 2);
    expect(many.at(-1)).toBe("and 5 more");
  });
});
