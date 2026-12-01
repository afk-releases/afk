import { describe, expect, it } from "vitest";
import { evidenceAdded, evidenceIn, evidenceWarning, headingKey, rulesOf, sentencesIn, statementsLengthened } from "./rule-text";

/* AFK-6573: what a write adds to a policy's rule texts, and how a rule is matched across versions. */
const POLICY = [
  "## Proof every change carries",
  "",
  "### 1.2 The Do's proof",
  "",
  "A Do proves its change on a copy of its branch.",
  "",
  "### 1.3 The Verify",
  "",
  "A Verify reads the diff.",
  "",
  "## Pages",
  "Applies to: `src/app/**`",
  "",
  "### A row says nothing twice",
  "",
  "Each fact once.",
].join("\n");

const added = (rule: string, text: string) => POLICY.replace(rule, `${rule} ${text}`);

describe("rulesOf and headingKey", () => {
  it("takes each ### rule to the next heading, keyed by its number or, with none, its text", () => {
    expect(rulesOf(POLICY).map((r) => [r.key, r.text.length])).toEqual([
      ["#1.2", "### 1.2 The Do's proof\n\nA Do proves its change on a copy of its branch.".length],
      ["#1.3", "### 1.3 The Verify\n\nA Verify reads the diff.".length],
      ["a row says nothing twice", "### A row says nothing twice\n\nEach fact once.".length],
    ]);
    expect(headingKey("1.2 The Do's proof, reworded")).toBe(headingKey("1.2 The Do's proof"));
  });
});

describe("evidence a write adds to a rule", () => {
  it.each([
    ["a date", "On 3 Nov 2026 a Do skipped it.", "date"],
    ["an ISO date", "Seen 2026-11-03.", "date"],
    ["a month first", "Seen Nov 3.", "date"],
    ["a commit id", "Landed as afk 4e6c4ca.", "commit"],
    ["a full commit id", `Landed as ${"4e6c4ca".padEnd(40, "a")}.`, "commit"],
    ["an until clause", "Until AFK-6574 lands, it reads by hand.", "until"],
  ])("finds %s", (_, text, kind) => {
    expect(evidenceAdded(POLICY, added("A Do proves its change on a copy of its branch.", text))).toEqual([{ heading: "The Do's proof", kinds: [kind] }]);
  });

  it("finds none in words alone, a hex word, a UUID, a ref or a number", () => {
    const words = "It reads the deadbeef cafebabe case, doc:0739a3dc-0224-424f-bdc6-2aba3bfca88d, AFK-2563, 10 Decisions, 1,234 rows, and waits until it lands.";
    expect(evidenceIn(words)).toEqual({ date: 0, commit: 0, until: 0 });
    expect(evidenceAdded(POLICY, added("Each fact once.", words))).toEqual([]);
    expect(evidenceWarning(POLICY, added("Each fact once.", words))).toBeNull();
  });

  it("counts only what is more than the rule held, matching a reworded numbered rule by its number", () => {
    const before = added("A Verify reads the diff.", "Seen 3 Nov.");
    const after = before.replace("1.3 The Verify", "1.3 The Verify, reworded");
    expect(evidenceAdded(before, after)).toEqual([]);
    expect(evidenceAdded(before, after.replace("Seen 3 Nov.", "Seen 3 Nov and 4 Nov."))).toEqual([{ heading: "The Verify, reworded", kinds: ["date"] }]);
  });

  it("finds evidence in a new rule, and none in a section's text outside a rule", () => {
    const rule = POLICY.replace("## Pages", "### 1.4 After landing\n\nSince 4e6c4ca, on 11 Nov.\n\n## Pages");
    expect(evidenceAdded(POLICY, rule)).toEqual([{ heading: "After landing", kinds: ["date", "commit"] }]);
    expect(evidenceAdded(POLICY, POLICY.replace("## Pages\n", "## Pages\nOn 11 Nov, 4e6c4ca.\n"))).toEqual([]);
  });

  it("warns naming the kinds and the rules, where evidence goes, and no figure", () => {
    const after = added("A Do proves its change on a copy of its branch.", "On 3 Nov 2026, afk 4e6c4ca, until AFK-6574 lands.").replace("Each fact once.", "Each fact once (11 Nov).");
    const warning = evidenceWarning(POLICY, after)!;
    expect(warning).toContain(`a date, a commit id and an "until" clause to the rule "The Do's proof"`);
    expect(warning).toContain(`a date to the rule "A row says nothing twice"`);
    expect(warning).toContain("the record its section links");
    expect(warning).not.toMatch(/\d/);
  });
});

/* AFK-9071: a rule's statement is one sentence, and a write that adds a second warns. */
const STATED = [
  "## Proof every change carries",
  "",
  "### 1.2 The Do's proof",
  "",
  "> A Do proves its change on a copy of its branch.",
  "",
  "It says where, because a Verify reads it.",
  "",
  "### 1.3 The Verify",
  "",
  "A Verify reads the diff.",
].join("\n");

describe("sentences in a statement", () => {
  it.each([
    ["one sentence", "> A Do proves its change.", 1],
    ["one with no stop", "> A Do proves its change", 1],
    ["two", "> A Do proves its change. It says where.", 2],
    ["a second opening with afk", "> A Do proves its change. afk reads it.", 2],
    ["a second opening with a code span", "> A Do proves its change. `land` reads it.", 2],
    ["a question and an exclamation", "> Does it prove it? It must!", 2],
    ["a stop inside closing marks", "> A Do proves it (on a copy.) It says where.", 2],
    ["a stop before emphasis", "> A Do **proves it.** It says where.", 2],
    ["e.g. inside one", "> A Do proves its change, e.g. on a copy of its branch.", 1],
    ["i.e., etc. and vs. inside one", "> A Do proves it, i.e. on a copy, its own etc. and never main vs. a tier.", 1],
    ["a version number inside one", "> A Do pins node 24.22.1 and Next 16.0 for its proof.", 1],
    ["stops inside a code span", "> A Do runs `pnpm exec vitest run src/lib/a.test.ts. Then b.` first.", 1],
    ["two lines of one", "> A Do proves its change\n> on a copy of its branch.", 1],
    ["two lines of two", "> A Do proves its change.\n> It says where.", 2],
  ])("counts %s", (_, statement, n) => {
    expect(sentencesIn(statement)).toBe(n);
  });
});

describe("a statement a write lengthens", () => {
  const after = (from: string, to: string) => STATED.replace(from, to);

  it("warns where a write takes a statement from one sentence to two, naming the rule without its number", () => {
    const two = after("> A Do proves its change on a copy of its branch.", "> A Do proves its change on a copy of its branch. It says where.");
    expect(statementsLengthened(STATED, two)).toEqual(["The Do's proof"]);
    const warning = evidenceWarning(STATED, two)!;
    expect(warning).toContain(`the statement of the rule "The Do's proof"`);
    expect(warning).toContain("A rule's statement is one sentence of what the rule requires");
    expect(warning).toContain("the rest go in the rule's body");
    expect(warning).not.toMatch(/\d/);
  });

  it("warns on a new statement of two sentences, and on a new rule opening with one", () => {
    const stated = after("A Verify reads the diff.", "> A Verify reads the diff. It reads the proof.");
    expect(statementsLengthened(STATED, stated)).toEqual(["The Verify"]);
    const rule = `${STATED}\n\n### 1.4 After landing\n\n> A Do reads the boot. It closes.`;
    expect(statementsLengthened(STATED, rule)).toEqual(["After landing"]);
    expect(statementsLengthened(STATED, `${STATED}\n\n### 1.4 After landing\n\n> A Do reads the boot.`)).toEqual([]);
  });

  it("says nothing of a statement reworded within one sentence, one shortened, or one whose rule was renumbered by name", () => {
    expect(evidenceWarning(STATED, after("on a copy of its branch.", "on a pinned copy of its own branch, e.g. one of v1.2."))).toBeNull();
    const two = after("on a copy of its branch.", "on a copy. It says where. It names the commit.");
    expect(statementsLengthened(two, two.replace(" It names the commit.", ""))).toEqual([]);
    expect(statementsLengthened(two, two.replace("1.2 The Do's proof", "1.2 The Do's proof, reworded"))).toEqual([]);
  });

  it("says nothing of a write to a rule's body only", () => {
    expect(evidenceWarning(STATED, after("It says where, because a Verify reads it.", "It says where. A Verify reads it. It names the commit."))).toBeNull();
  });

  it("warns of both evidence and a statement in one write, naming each", () => {
    const both = after("> A Do proves its change on a copy of its branch.", "> A Do proves its change on a copy. On 3 Nov 2026 one didn't.");
    const warning = evidenceWarning(STATED, both)!;
    expect(warning).toContain(`a date to the rule "The Do's proof"`);
    expect(warning).toContain(`the statement of the rule "The Do's proof"`);
    expect(warning).not.toMatch(/\d/);
  });

  it("names every rule it lengthens", () => {
    const many = after("> A Do proves its change on a copy of its branch.", "> A Do proves it. It says where.").replace("A Verify reads the diff.", "> A Verify reads it. It reads the proof.");
    expect(evidenceWarning(STATED, many)).toContain(`the statement of the rules "The Do's proof" and "The Verify"`);
  });
});
