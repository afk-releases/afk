import { describe, expect, it } from "vitest";
import { globsMatch, headingsCited, headingsOf, NO_STATEMENT, policiesBlock, proseLength, policyReach, policyShape, policyWarning, POLICY_WHOLE_LIMIT, sectionOf, verifyRulesBlock, type PolicyDoc, type Section } from "./policies";

const DOC = [
  "# Standard",
  "## Migrations",
  "Each one reversible.",
  "```",
  "## not a heading",
  "```",
  "### Backfills",
  "Batched.",
  "## Tills",
  "Offline first.",
  "## Migrations",
  "Again.",
].join("\n");

describe("a policy's headings", () => {
  it("skips what sits in fenced code", () => {
    expect(headingsOf(DOC).map((h) => h.text)).toEqual(["Standard", "Migrations", "Backfills", "Tills", "Migrations"]);
  });
});

describe("a policy read by section", () => {
  it("is the heading and what sits under it, up to the next at its level", () => {
    const s = sectionOf(DOC, "migrations") as Section;
    expect(s.text).toBe(["## Migrations", "Each one reversible.", "```", "## not a heading", "```", "### Backfills", "Batched."].join("\n"));
    expect(s.repeats).toBe(1);
  });

  it("takes a heading with its #s", () => {
    expect((sectionOf(DOC, "### Backfills") as Section).text).toBe("### Backfills\nBatched.");
  });

  it("is null where no heading matches", () => {
    expect(sectionOf(DOC, "Payments")).toBeNull();
  });
});

// Shaped like the Verification standard's headings, with a tree document's bracketed ones.
const STANDARD = [
  "# Verification standard",
  "## 1. What proves a change",
  "### 1.1 The lander, on every landing",
  "Checks.",
  "### 1.2 The Do's proof",
  "What you ran.",
  "#### 1.2.1 A migration",
  "Against a copy.",
  "### 1.3 The Verify",
  "Reads the diff.",
  "## 2. What a Verify reads a change for",
  "### 2.11 The store's documents",
  "Present tense.",
  "## 3. What a Do may leave unproved, and why",
  "Little.",
  "## A sandboxed cell (AFK-1135, from afk-cell 0.1.32)",
  "Kata.",
  "## The connection (`connection.ts`, `driver.ts`)",
  "One pool.",
  "## The connections pool",
  "Sized.",
  "## *A hover title only adds*",
  "Never the only label.",
  "## Pages",
  "First.",
  "## Pages",
  "Second.",
  "## Pages that poll",
  "Every nudge.",
].join("\n");

const named = (section: string) => {
  const s = sectionOf(STANDARD, section);
  return s && "heading" in s ? s.heading.text : s;
};

describe("a section asked for by less than its whole heading", () => {
  it("finds a heading by its number, its dot optional on either side", () => {
    expect(named("1.2")).toBe("1.2 The Do's proof");
    expect(named("1.2.")).toBe("1.2 The Do's proof");
    expect(named("3")).toBe("3. What a Do may leave unproved, and why");
    expect(named("2.11")).toBe("2.11 The store's documents");
    expect(sectionOf(STANDARD, "1.2")).toMatchObject({ text: "### 1.2 The Do's proof\nWhat you ran.\n#### 1.2.1 A migration\nAgainst a copy.", repeats: 0 });
  });

  it("never takes a number as the opening of a longer one", () => {
    expect(named("1.2.1")).toBe("1.2.1 A migration");
    expect(named("2.1")).toBeNull();
    expect(named("4")).toBeNull();
  });

  it("finds a heading by its opening words, at a word boundary", () => {
    expect(named("A sandboxed cell")).toBe("A sandboxed cell (AFK-1135, from afk-cell 0.1.32)");
    expect(named("the connection")).toBe("The connection (`connection.ts`, `driver.ts`)");
    expect(named("1.2 The Do")).toBe("1.2 The Do's proof");
    expect(named("A sand")).toBeNull();
  });

  it("compares without inline marks", () => {
    expect(named("A hover title only adds")).toBe("*A hover title only adds*");
    expect(named("*A hover title*")).toBe("*A hover title only adds*");
    expect(named("The connection (connection.ts")).toBe("The connection (`connection.ts`, `driver.ts`)");
  });

  it("names the candidates where opening words fit several headings", () => {
    expect(sectionOf(STANDARD, "The conn")).toBeNull();
    const several = sectionOf(STANDARD, "The");
    expect(several && "candidates" in several && several.candidates.map((h) => h.text)).toEqual([
      "The connection (`connection.ts`, `driver.ts`)",
      "The connections pool",
    ]);
  });

  it("lets a whole heading win over one it opens", () => {
    expect(sectionOf(STANDARD, "pages")).toMatchObject({ text: "## Pages\nFirst.", repeats: 1 });
  });

  it("takes the first where every candidate has the same text", () => {
    const doc = ["## Pages (AFK-1)", "First.", "## Pages (AFK-1)", "Second."].join("\n");
    expect(sectionOf(doc, "Pages")).toMatchObject({ text: "## Pages (AFK-1)\nFirst.", repeats: 1 });
  });
});

/* AFK-3345: a policy's shape, and what a change meets of it. */
describe("a policy's shape", () => {
  const SHAPED = [
    "Applies to: `src/**`, `afk:deploy/**`, `scripts/**`",
    "",
    "Preamble prose.",
    "# Verification standard",
    "## Core rules",
    "### 2.11 The doctrine",
    "Said once.",
    "## The store",
    "",
    "Applies to: `src/lib/store/**`, `afk:migrations/**`",
    "",
    "### 2.3 Reversible",
    "Each one.",
    "## Pages",
    "Applies to: `src/app/**`",
    "### 1.2.9 Drive it",
    "On the tier.",
    "## Known exceptions",
    "Noise accepted.",
  ].join("\n");

  it("reads the policy's scope, its core and its parts with their globs", () => {
    const shape = policyShape(SHAPED)!;
    expect(shape.appliesTo).toEqual(["src/**", "afk:deploy/**", "scripts/**"]);
    expect(shape.core.map((c) => c.heading)).toEqual(["Core rules", "Known exceptions"]);
    expect(shape.parts.map((p) => [p.heading, p.globs])).toEqual([
      ["The store", ["src/lib/store/**", "afk:migrations/**"]],
      ["Pages", ["src/app/**"]],
    ]);
    expect(shape.parts[0].text).toBe(["## The store", "", "Applies to: `src/lib/store/**`, `afk:migrations/**`", "", "### 2.3 Reversible", "Each one."].join("\n"));
  });

  /* AFK-11679 */
  it("gives a part that takes another by name that part's globs as well as its own, read once every part is, wherever it sits", () => {
    const shape = policyShape(
      [
        "## Memoised reads",
        'Applies to: part "Reads a page makes on every nudge", `src/lib/read-memo.ts`',
        "### 2.14 Kept",
        "## Reads a page makes on every nudge",
        "Applies to: `src/app/api/**`, `afk:src/lib/*-read.ts`, part “Tiers”",
        "## Tiers",
        "Applies to: `scripts/seed-tier.mts`",
        "## Loops",
        'Applies to: part "Loops back", `src/a.ts`',
        "## Loops back",
        'Applies to: part "loops"',
      ].join("\n"),
    )!;
    expect(shape.parts.map((p) => [p.heading, p.globs, p.takes])).toEqual([
      ["Memoised reads", ["src/lib/read-memo.ts", "src/app/api/**", "afk:src/lib/*-read.ts", "scripts/seed-tier.mts"], ["Reads a page makes on every nudge"]],
      ["Reads a page makes on every nudge", ["src/app/api/**", "afk:src/lib/*-read.ts", "scripts/seed-tier.mts"], ["Tiers"]],
      ["Tiers", ["scripts/seed-tier.mts"], []],
      // A name matches a heading as a section name does, case-folded, and a loop takes each part once.
      ["Loops", ["src/a.ts"], ["Loops back"]],
      ["Loops back", ["src/a.ts"], ["loops"]],
    ]);
    expect(policyReach(shape, "afk", ["src/lib/todos-read.ts"]).touched.map((p) => p.heading)).toEqual(["Memoised reads", "Reads a page makes on every nudge"]);
    // A glob in backticks is never a part's name, nor a prefix that looks like one.
    expect(policyShape('## P\nApplies to: `part "Tiers"`, `part:x/**`\n## Tiers\nApplies to: `t/**`')!.parts[0]).toMatchObject({ globs: ['part "Tiers"', "part:x/**"], takes: [] });
  });

  it("takes nothing for a part named that isn't there, and the warning names it", () => {
    const doc = ['## P', 'Applies to: part "Reads on every nudge", `a/**`', "## Reads a page makes on every nudge", "Applies to: `src/app/api/**`"].join("\n");
    expect(policyShape(doc)!.parts[0].globs).toEqual(["a/**"]);
    expect(policyWarning(doc, ["afk"])).toBe('part "Reads on every nudge" names no part of this policy, so it takes no paths: a part\'s `Applies to:` line takes another\'s by its heading, word for word.');
    expect(policyWarning(doc.replace("Reads on every nudge", "Reads a page makes on every nudge"), ["afk"])).toBeNull();
  });

  // AFK-13515: by heading alone, as every part is; `read_doc` with `paths` reads what it takes.
  it("lists a part that takes another by its heading alone in the briefing", () => {
    const doc = ["Applies to: `src/**`", "## Core", "C.", "## Nudge", "Applies to: `src/app/api/**`", "## Memo", 'Applies to: part "Nudge", `src/lib/read-memo.ts`'].join("\n");
    const block = policiesBlock([{ id: "d", title: "Verification standard", roleJob: "tech_lead", content: doc }]).join("\n");
    expect(block).toContain("  - Part: Nudge\n  - Part: Memo");
    expect(block).not.toContain("src/");
  });

  it("has none where nothing says what it applies to", () => {
    expect(policyShape("## Principles\nA.\n## Terms\nB.")).toBeNull();
  });

  it("is shaped by a policy-level scope alone", () => {
    expect(policyShape("Applies to: `src/components/**`\n## Principles\nA.")).toEqual({
      appliesTo: ["src/components/**"],
      core: [{ heading: "Principles", text: "## Principles\nA.", line: 1, rules: [], quoted: "## Principles\nA." }],
      parts: [],
    });
  });

  /* AFK-6731: a rule's statement is a blockquote that is the first thing under its heading. */
  it("reads each rule's statement, and none where a rule has none or its blockquote comes after other text", () => {
    const shape = policyShape(
      [
        "## Core",
        "Record: [a record](doc:r)",
        "### 1.1 Stated",
        "",
        "> Every change is proved.",
        "> On a copy of its branch.",
        "",
        "Why, at length.",
        "### 1.2 Unstated",
        "Text first.",
        "> A quotation, not a statement.",
        "#### 1.2.1 Nested and stated",
        "> Each nested rule has its own.",
        "More.",
        "## Part",
        "Applies to: `src/**`",
        "### 2.1 Stated in a part",
        "> Parts too.",
      ].join("\n"),
    )!;
    expect(shape.core[0].rules).toEqual([
      { heading: "1.1 Stated", line: 2, statement: "> Every change is proved.\n> On a copy of its branch." },
      { heading: "1.2 Unstated", line: 8, statement: null },
      { heading: "1.2.1 Nested and stated", line: 11, statement: "> Each nested rule has its own." },
    ]);
    expect(shape.parts[0].rules).toEqual([{ heading: "2.1 Stated in a part", line: 16, statement: "> Parts too." }]);
    // The section as a Verify is quoted it (AFK-12682): its heading, each rule's heading and statement, an unstated rule's heading alone, and no record line (AFK-13630).
    expect(shape.core[0].quoted).toBe(
      [
        "## Core",
        "### 1.1 Stated",
        "",
        "> Every change is proved.",
        "> On a copy of its branch.",
        "",
        "### 1.2 Unstated",
        "",
        NO_STATEMENT,
        "",
        "#### 1.2.1 Nested and stated",
        "",
        "> Each nested rule has its own.",
      ].join("\n"),
    );
  });

  /* AFK-12682 */
  it("quotes a section with no rule heading whole, as a starter text's numbered list is adopted, but for its Applies to: line", () => {
    const shape = policyShape(["## Principles", "Prose.", "1. A rule in a list.", "## A part", "", "Applies to: `src/**`", "2. Another."].join("\n"))!;
    expect([...shape.core, ...shape.parts].map((s) => s.quoted)).toEqual(["## Principles\nProse.\n1. A rule in a list.", "## A part\n\n2. Another."]);
  });

  it("says which parts a set of paths touches", () => {
    const shape = policyShape(SHAPED)!;
    const reach = policyReach(shape, "afk", ["src/lib/store/todos.ts", "README.md"]);
    expect(reach.applies).toBe(true);
    expect(reach.touched.map((p) => p.heading)).toEqual(["The store"]);
    expect(reach.untouched.map((p) => p.heading)).toEqual(["Pages"]);
    expect(policyReach(shape, "afk", ["src/lib/x.ts"]).touched).toEqual([]);
  });

  it("doesn't apply where the paths miss its scope, and meets every part where they couldn't be read", () => {
    const shape = policyShape(SHAPED)!;
    expect(policyReach(shape, "afk", ["README.md"])).toMatchObject({ applies: false, touched: [] });
    expect(policyReach(shape, "afk", null)).toMatchObject({ applies: true, touched: shape.parts });
  });

  it("keeps a repo-prefixed glob to its repo, and reads a bare one in any", () => {
    const shape = policyShape(SHAPED)!;
    // afk-deploy has its own migrations/: the afk: part doesn't meet it.
    expect(globsMatch(["afk:migrations/**"], "afk-deploy", ["migrations/0001.sql"])).toBe(false);
    expect(globsMatch(["afk:migrations/**"], "afk", ["migrations/0001.sql"])).toBe(true);
    expect(globsMatch(["src/app/**"], "afk-deploy", ["src/app/page.tsx"])).toBe(true);
    expect(policyReach(shape, "afk-deploy", ["deploy/hub.sh"]).applies).toBe(false);
    expect(policyReach(shape, "afk-deploy", ["src/app/x.tsx"]).touched.map((p) => p.heading)).toEqual(["Pages"]);
    expect(globsMatch([], "afk", ["anything"])).toBe(false);
  });
});

describe("a change Verify's quoted rules", () => {
  const policy = (content: string, title = "Verification standard"): PolicyDoc => ({ id: "doc-1", title, roleJob: "tech_lead", content });
  const DOC = [
    "## Core",
    "Core prose above the rules.",
    "### 2.11 Said once",
    "> A fact is written once, as ```fenced``` code says.",
    "Core text.",
    "```",
    "a fence inside",
    "```",
    "## The store",
    "Applies to: `src/lib/store/**`",
    "Store prose.",
    "### 2.3 Reversible",
    "> Every migration reverses.",
    "Store text.",
    "## Pages",
    "Applies to: `src/app/**`",
    "### 3.1 Pages rule",
    "> Pages statement.",
    "Pages text.",
  ].join("\n");

  it("quotes the core and the touched part by headings and statements, in a fence nothing inside closes, and none of the others", () => {
    const text = verifyRulesBlock([policy(DOC)], "afk", ["src/lib/store/x.ts"]).join("\n");
    expect(text).toContain("Verification standard (doc_id: doc-1), in its owner's words, from the store as this round starts: its core (Core) and the parts The store.");
    expect(text).toContain("````markdown\n## Core\n### 2.11 Said once\n\n> A fact is written once, as ```fenced``` code says.\n\n## The store\n### 2.3 Reversible\n\n> Every migration reverses.\n````");
    expect(text).toContain("Its other parts, not quoted, as this change touches none of their paths: Pages.");
    // Named by heading alone: their globs are no part of a Verify's brief (AFK-8819).
    expect(text).not.toContain("`src/app/**`");
    expect(text).not.toContain("Pages statement.");
  });

  /* AFK-12682: a part's Applies to: line, however long, is no part of what a Verify is quoted, read or not. */
  it("quotes a touched part with no Applies to: line, whether or not its paths were read", () => {
    const many = Array.from({ length: 400 }, (_, i) => `\`src/lib/m${i}-read.ts\``);
    const long = ["## Core", "Core text.", "## The nudge path", `Applies to: ${many.join(", ")}, \`src/app/api/**\`, \`afk-deploy:**/*.tf\``, "Every look reads once.", "### 2.14 Memoised", "> A read is kept.", "The why."].join("\n");
    expect(long.length).toBeGreaterThan(7_500);
    for (const paths of [["src/lib/m7-read.ts", "README.md"], null]) {
      const text = verifyRulesBlock([policy(long)], "afk", paths).join("\n");
      expect(text).toContain("```markdown\n## Core\nCore text.\n\n## The nudge path\n### 2.14 Memoised\n\n> A read is kept.\n```");
      expect(text).not.toContain("-read.ts");
      expect(text.length).toBeLessThan(1_500);
    }
  });

  it("quotes the core alone where no part is touched", () => {
    const text = verifyRulesBlock([policy(DOC)], "afk", ["README.md"]).join("\n");
    expect(text).toContain("## Core\n### 2.11 Said once");
    expect(text).toContain("and no part.");
    expect(text).not.toContain("## The store");
    expect(text).not.toContain("## Pages");
  });

  it("quotes every part where the paths couldn't be read, and says why", () => {
    const text = verifyRulesBlock([policy(DOC)], "afk", null, "couldn't be worked out: no main").join("\n");
    expect(text).toContain("This branch's paths couldn't be read (couldn't be worked out: no main), so every part is quoted.");
    expect(text).toContain("> Every migration reverses.");
    expect(text).toContain("> Pages statement.");
  });

  /* AFK-12682 */
  const PROSE = [
    "## Core",
    "",
    "Record: [the record](doc:r)",
    "",
    "A preamble that grew.",
    "",
    "**Measures.** A line of its own.",
    "### 2.11 Said once",
    "> A fact is written once.",
    "",
    "The long why of 2.11.",
    "### 2.12 Not stated yet",
    "Its whole text.",
    "> A quotation inside its body.",
    "#### 2.12.1 Nested and stated",
    "> Each nested rule has its own.",
    "More of 2.12.1.",
    "## The store",
    "Applies to: `src/lib/store/**`",
    "Record: [the store's record](doc:s)",
    "Store prose.",
    "### 2.3 Reversible",
    "> Every migration reverses.",
    "> Down as well as up.",
    "The long why of 2.3.",
    "## Pages",
    "Applies to: `src/app/**`",
    "### 3.1 Pages rule",
    "> Pages statement.",
    "## Test shape",
    "**Test shape** (starter version 3)",
    "1. Test through real edges.",
  ].join("\n");

  it("quotes each section's heading and each rule's heading and statement, an unstated rule's heading alone, and none of the prose or record lines", () => {
    const text = verifyRulesBlock([policy(PROSE)], "afk", ["src/lib/store/x.ts"]).join("\n");
    expect(text).toContain(
      [
        "```markdown",
        "## Core",
        "### 2.11 Said once",
        "",
        "> A fact is written once.",
        "",
        "### 2.12 Not stated yet",
        "",
        NO_STATEMENT,
        "",
        "#### 2.12.1 Nested and stated",
        "",
        "> Each nested rule has its own.",
        "",
        "## The store",
        "### 2.3 Reversible",
        "",
        "> Every migration reverses.",
        "> Down as well as up.",
        "",
        "## Test shape",
        "**Test shape** (starter version 3)",
        "1. Test through real edges.",
        "```",
      ].join("\n"),
    );
    for (const prose of ["A preamble that grew.", "Measures", "The long why", "Its whole text.", "A quotation inside its body.", "More of 2.12.1.", "Store prose.", "Applies to:", "Pages statement.", "Record: ["]) expect(text).not.toContain(prose);
    expect(text).toContain("  Only each section's heading and each rule's heading and statement are quoted, and a section with no rule whole. Each section's record is named on its `Record:` line, which `read_doc` with the section's heading returns. Any section or rule is read in full with `read_doc` (doc_id: doc-1), its heading, number or name as `section`, where the diff needs it.");
  });

  it("quotes no line that isn't the block's own, a section's heading, a rule's heading or statement, an unstated rule's mark, or a line of a section with no rule", () => {
    const scoped = policy("Applies to: `src/components/**`\n## Principles\nP.", "Scoped");
    const lines = [...verifyRulesBlock([policy(PROSE), policy(DOC, "UX standard")], "afk", null), ...verifyRulesBlock([scoped], "afk", ["src/lib/x.ts"])];
    const ruleless = new Set([PROSE, DOC].flatMap((d) => [...policyShape(d)!.core, ...policyShape(d)!.parts]).filter((s) => s.rules.length === 0).map((s) => `## ${s.heading}`));
    expect([...ruleless]).toEqual(["## Test shape"]);
    // Each kind of line, by where it may stand: outside the fence, or inside it. A record line is none of them, and no policy's line holds a glob in backticks (AFK-13630).
    const OUTSIDE: [string, RegExp][] = [
      ["lead", /^- The rules this change meets/],
      ["policy", /^- (?!.*`[^`]*[*/][^`]*`).+ \(doc_id: [^)]+\), in its owner's words/],
      ["doesn't apply", /^- (?!.*`[^`]*[*/][^`]*`).+ \(doc_id: [^)]+\) doesn't apply to this change/],
      ["read whole", /^ {2}Only each section's heading and each rule's/],
    ];
    const INSIDE: [string, RegExp][] = [
      ["rule", /^#{3,} /],
      ["statement", /^ {0,3}>/],
      ["unstated", new RegExp(`^${NO_STATEMENT.replace(/[.()]/g, "\\$&")}$`)],
      ["blank", /^$/],
    ];
    const kindIn = (table: [string, RegExp][], line: string, where: string) => table.find(([, re]) => re.test(line))?.[0] ?? `${where}: ${line}`;
    let fence: string | null = null;
    let section = "";
    const kinds = lines.flatMap((block) => block.split("\n")).map((line) => {
      if (fence === null && /^`{3,}markdown$/.test(line)) fence = line.replace("markdown", "");
      else if (fence === null) return kindIn(OUTSIDE, line, "outside");
      else if (line === fence) fence = null;
      else if (line.startsWith("## ")) section = line;
      else return ruleless.has(section) ? "a section with no rule" : kindIn(INSIDE, line, "inside");
      return line.startsWith("## ") ? "section" : "fence";
    });
    expect(kinds.filter((k) => k.startsWith("outside:") || k.startsWith("inside:"))).toEqual([]);
    expect(new Set(kinds)).toEqual(new Set(["lead", "policy", "doesn't apply", "read whole", "fence", "section", "rule", "statement", "unstated", "blank", "a section with no rule"]));
  });

  it("measures a section's prose without its Applies to: and record lines", () => {
    const shape = policyShape(PROSE)!;
    expect(proseLength(shape.core[0].text)).toBe("A preamble that grew.\n\n**Measures.** A line of its own.".length);
    expect(shape.parts.map((s) => proseLength(s.text))).toEqual(["Store prose.".length, 0]);
    // A section with no rule is all prose.
    expect(proseLength(shape.core[1].text)).toBe("**Test shape** (starter version 3)\n1. Test through real edges.".length);
  });

  it("says where a policy doesn't apply, and leaves a policy with no shape to the briefing", () => {
    const scoped = policy("Applies to: `src/components/**`\n## Principles\nP.", "UX standard");
    const plain = policy("## Secrets\nNone in a log.", "Security standard");
    const lines = verifyRulesBlock([scoped, plain], "afk", ["src/lib/x.ts"]);
    // AFK-13630: one line naming no glob, which the line-by-line test holds too.
    expect(lines).toContain("- UX standard (doc_id: doc-1) doesn't apply to this change: this branch touches none of the paths its opening `Applies to:` line names in afk.");
    expect(lines.join("\n")).not.toContain("Security standard");
    expect(verifyRulesBlock([plain], "afk", ["x"])).toEqual([]);
  });
});

describe("a policy's warning", () => {
  it("names no number, and nothing where every section reads whole", () => {
    expect(policyWarning("## Core\nshort", ["afk"])).toBeNull();
    const long = policyWarning(`## Core\n${"x".repeat(POLICY_WHOLE_LIMIT)}\n## P\nApplies to: \`a/**\`\nshort`, ["afk"])!;
    expect(long).toMatch(/"Core" no longer returns in one read_doc/);
    expect(long).not.toMatch(/\d/);
  });

  it("names a repo prefix that names no repo, and judges none where the repos aren't known", () => {
    const doc = "## P\nApplies to: `afk:src/**`, `afk-depoy:terraform/**`\nx";
    expect(policyWarning(doc, ["afk", "afk-deploy"])).toMatch(/`afk-depoy:terraform\/\*\*` names no repo of this product/);
    expect(policyWarning(doc, null)).toBeNull();
  });
});

/* AFK-3348: which headings a Verify finding's rule text cites, on rule texts from afk's own verifications.findings. */
describe("the headings a finding cites", () => {
  const VS = [
    "# Verification standard",
    "## 1. What proves a change",
    "### 1.1 The lander, on every landing",
    "### 1.2 The Do's proof",
    "## 2. What a Verify reads a change for",
    "### 2.1 The done-when is met",
    "### 2.11 The documents stay true",
    "### 2.12 What is published names nobody else",
    "## 3. What a Do may leave unproved, and why",
  ].join("\n");
  const UX = ["## Principles", "### A caption is true of the state beside it", "### A hover title only adds, and is true", "## Patterns"].join("\n");
  const cites = (text: string, content = VS, titles = ["Verification standard"]) => {
    const c = headingsCited(text, content, titles);
    return c && { headings: c.headings.map((h) => h.text), unmatched: c.unmatched };
  };

  it("counts two numbers in one finding toward both", () => {
    expect(
      cites("Verification standard 1.2 (\"The documents the change makes untrue, corrected before the Verify is asked\") and 2.11 (\"A store document the change makes untrue is corrected with edit_doc before the pass\")"),
    ).toEqual({ headings: ["1.2 The Do's proof", "2.11 The documents stay true"], unmatched: [] });
  });

  it("counts a number and a gate in one finding", () => {
    expect(cites("Verification standard 2.12 and 1.1's Public gate (afk is published: nothing names another client, its products, repos, ref prefixes or GitHub owners)")).toEqual({
      headings: ["1.1 The lander, on every landing", "2.12 What is published names nobody else"],
      unmatched: [],
    });
  });

  it("finds the title at the end", () => {
    expect(cites("A check red on main stops every landing until it is green (Verification standard 1.1)")?.headings).toEqual(["1.1 The lander, on every landing"]);
  });

  it("reads the § forms and section N", () => {
    expect(cites("Verification standard §2 rule 11, \"The documents stay true\": a store document the change makes untrue is corrected with edit_doc before the pass.")?.headings).toEqual(["2.11 The documents stay true"]);
    expect(cites("Verification standard §2.11: a store document the change makes untrue is corrected with edit_doc before the pass. §2.1: every line of the done-when is met")?.headings).toEqual([
      "2.1 The done-when is met",
      "2.11 The documents stay true",
    ]);
    expect(cites("Verification standard 2.1: \"Every line of the todo's done-when … is met, or the body says why not\"; section 3: anything the Do leaves unproved is named")?.headings).toEqual([
      "2.1 The done-when is met",
      "3. What a Do may leave unproved, and why",
    ]);
  });

  it("matches a UX principle by its opening words", () => {
    expect(cites("UX standard, *A hover title only adds*: the title must still be true", UX, ["UX standard"])).toEqual({ headings: ["A hover title only adds, and is true"], unmatched: [] });
    expect(cites("UX standard, Principles: \"A caption is true of the state beside it\" and \"A hover title only adds\"", UX, ["UX standard"])?.headings).toEqual([
      "A caption is true of the state beside it",
      "A hover title only adds, and is true",
    ]);
  });

  it("cites nothing where the text names no policy", () => {
    expect(cites("afk's AGENTS.md `# Commits` (read from main): \"The subject is a statement in the present tense, saying what is true once the commit lands\"")).toBeNull();
  });

  it("lists a number that names no heading, and leaves a version alone", () => {
    expect(cites("Verification standard 2.7: a page's reads on every nudge; fences need afk-cell 0.1.74")).toEqual({ headings: [], unmatched: ["2.7"] });
  });

  /* AFK-6487: the rule texts the 7 Nov UX pass listed by hand, as their Verifies wrote them. */
  const UX_NOW = [
    "# UX standard",
    "## Principles",
    "### A row's title yields last",
    "### An accessible name is copy",
    "### A control's box meets its floor at every width",
    "### A caption is true of the state beside it",
    "### A list's rows say what each one is about",
    "### A slow read that is kept is refreshed behind the visit, never in front of it",
    "## Patterns on every page",
    "### Dates are afk's own",
    "### Nothing a person starts waits in silence",
    "#### A failure reads in afk's words, never the browser's",
    "## Terms",
  ].join("\n");
  const uxCites = (text: string) => cites(text, UX_NOW, ["UX standard"])?.headings;

  it("reads a single-quoted name that holds an apostrophe", () => {
    expect(uxCites("UX standard, 'A row says nothing twice' and 'A list's rows say what each one is about'. The change's own checkLabel decides how a shard reads (Verification standard 2.8, one decider).")).toEqual([
      "A list's rows say what each one is about",
    ]);
    expect(uxCites("UX standard, 'A control's box meets its floor at every width' (Q8, WCAG 2.5.8): below `lg` a control is at least 44pt in both dimensions")).toEqual([
      "A control's box meets its floor at every width",
    ]);
  });

  it("reads a name written bare", () => {
    expect(uxCites("AFK-4353 acceptance criterion 2: the pop-out shows the unmet gates under Install now 'until they pass'; UX standard, A caption is true of the state beside it")).toEqual([
      "A caption is true of the state beside it",
    ]);
    expect(uxCites("UX standard, Patterns on every page, *Dates are afk's own*: words built on the server name a duration rather than a moment. A caption is true of the state beside it.")).toEqual([
      "A caption is true of the state beside it",
      "Dates are afk's own",
    ]);
    expect(uxCites("UX standard: A row’s title yields last, so the share picker gives way first")).toEqual(["A row's title yields last"]);
  });

  it("counts only the last heading of a › path", () => {
    expect(uxCites("UX standard, Principles › An accessible name is copy: \"A control that shows words is named by them first, in the order it shows them, and adds to them only after (WCAG 2.5.3)\"")).toEqual([
      "An accessible name is copy",
    ]);
    expect(uxCites("UX standard, Patterns on every page › Nothing a person starts waits in silence › A failure reads in afk's words, never the browser's: \"A 504 that isn't afk's JSON is the door's\"")).toEqual([
      "A failure reads in afk's words, never the browser's",
    ]);
  });

  it("reads a quotation that runs on from a heading into its rule", () => {
    expect(uxCites("UX standard, Principles: 'A slow read that is kept is refreshed behind the visit, never in front of it … Only the first read after a boot waits'; Verification standard 2.14 second paragraph")).toEqual([
      "A slow read that is kept is refreshed behind the visit, never in front of it",
    ]);
  });

  it("counts nothing for words that only resemble a name", () => {
    expect(uxCites("UX standard: the caption is true of the state, and a row's title yields to the picker; 'A caption is true of its state'")).toEqual([]);
    expect(uxCites("UX standard, \"A list's rows say what they are about\"; Terms aside, the rows say what each one is about")).toEqual([]);
    expect(uxCites("UX standard: Patterns on every pages and Nothing a person starts waits in silences")).toEqual([]);
  });

  it("reads no bare name toward a numbered policy, nor a section's", () => {
    const vs = `${VS}\n### 1.4 After landing\n## Pages\n### 4.1 A page reads its scope`;
    expect(cites("Verification standard 2.1: after landing a page reads its scope, and Pages hold nothing", vs)).toEqual({ headings: ["2.1 The done-when is met"], unmatched: [] });
    expect(uxCites("UX standard: Patterns on every page hold here, and Principles too")).toEqual([]);
  });

  it("reads no number toward a policy whose headings aren't numbered", () => {
    expect(cites("UX standard 2.11, \"A row says nothing twice\"", UX, ["UX standard"])).toEqual({ headings: [], unmatched: [] });
  });
});
