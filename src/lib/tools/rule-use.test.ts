import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "@/lib/domain/todos";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, updateDoc } from "@/lib/store/bound/docs";
import { createProduct, getTodo, recordUxPass } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, endVerification } from "@/lib/store/bound/verifications";
import { ROLE_COPY, ruleTextHolds, ruleUseStep } from "@/lib/role-copy";
import { ruleUseTools } from "./rule-use";
import type { RuleUse } from "../rule-use";

const STANDARD = [
  "# Verification standard",
  "## 1. What proves a change",
  "### 1.1 The lander, on every landing",
  "> Every landing runs the checks.",
  "### 1.2 The Do's proof",
  "## 2. What a Verify reads a change for",
  "### 2.11 The documents stay true",
  "## Charts",
  "Applies to: `afk-deploy:charts/**`",
  "### 2.20 A limit is proved under load",
].join("\n");

/** A product with a Verification standard and one todo, whose Verify rounds record `rules` as findings. */
async function seeded(name: string, rules: string[]) {
  const client = await createClient(`${name} ${Math.random()}`);
  const product = await createProduct(`${name} ${Math.random()}`, { clientId: client.id });
  const policy = await createDoc({ productId: product.id }, "Verification standard", STANDARD);
  const todo = (await getTodo((await createTodo(product.id, "a change", BY_HUMAN)).id))!;
  const doSession = await createSession("todo", todo.id, "Do", "do");
  const round = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: doSession.id,
    repoName: "afk",
    branch: "b",
    headSha: "a".repeat(40),
    patchId: "p".repeat(40),
    messagesId: "m".repeat(64),
    round: 1,
    proof: "the suite, green",
    disputes: [],
    rulings: [],
  });
  const finding = (rule: string, i: number) => ({ id: `F${i + 1}`, kind: "verification" as const, severity: "major" as const, rule, where: "w", why: "y", fix: "f" });
  await endVerification(round.id, "sent_back", rules.map(finding), null);
  return { product, todo, policy };
}

type Conn = { db: { prepare(sql: string): { run(...a: unknown[]): Promise<unknown> } } };

/** Dates every version a document has so far, as if written long before. */
async function writtenLongAgo(docId: string) {
  const conn = (globalThis as unknown as { __afkConnection: Conn }).__afkConnection.db;
  await conn.prepare("UPDATE document_versions SET at = '2026-01-01T00:00:00Z' WHERE document_id = ?").run(docId);
}

async function read(productId: string, args: Record<string, unknown>): Promise<RuleUse & { sinceIs: string }> {
  const [tool] = ruleUseTools(productId);
  return JSON.parse((await tool.run(args as never)) as string);
}

/* AFK-3348: read_rule_use counts which rules a product's own change Verifies cited. */
describe("read_rule_use", () => {
  it("counts each heading a finding cites, its last todos, what no finding cited, and what cites none", async () => {
    const { product, todo } = await seeded("Rule use", [
      "Verification standard 1.2 (the proof) and 2.11 (the documents)",
      "Verification standard §2 rule 11, \"The documents stay true\"",
      "Verification standard 2.7: a page's reads",
      "Verification standard 1.2 and 2.7",
      "afk's AGENTS.md `# Commits`",
    ]);
    const use = await read(product.id, { policy: "verification standard" });
    expect(use.policy).toBe("Verification standard");
    expect(use.findings).toBe(4);
    expect(use.sinceIs).toBe("30 days ago, with no codebase pass recorded");
    const rule = (h: string) => use.sections.flatMap((s) => s.rules).find((r) => r.heading === h)!;
    expect(rule("2.11 The documents stay true")).toMatchObject({ cited: 2, todos: [todo.ref] });
    expect(rule("1.2 The Do's proof").cited).toBe(2);
    expect(use.sections.map((s) => [s.heading, s.part ?? null])).toEqual([
      ["1. What proves a change", null],
      ["2. What a Verify reads a change for", null],
      ["Charts", ["afk-deploy:charts/**"]],
    ]);
    expect(use.uncited).toEqual(["1.1 The lander, on every landing", "2.20 A limit is proved under load"]);
    // Every rule that doesn't open with its statement (AFK-6731); a section isn't one.
    expect(use.unstated).toEqual(["1.2 The Do's proof", "2.11 The documents stay true", "2.20 A limit is proved under load"]);
    expect(use.unmatched).toEqual([expect.objectContaining({ todo: todo.ref, numbers: ["2.7"] })]);
    // A number naming no heading is counted beside a finding's other citations, not only where it is the finding's only one.
    expect(use.numbersUnmatched).toEqual([{ heading: "2.7", cited: 2, lastAt: expect.any(String), todos: [todo.ref] }]);
    // It shows what keeping costs and states no limit (AFK-6573).
    expect(Object.keys(use.sections[0])).toEqual(["heading", "cited", "lastAt", "todos", "length", "grew", "proseLength", "proseGrew", "rules"]);
    expect(JSON.stringify(use)).not.toMatch(/"(limit|cap|max|over)\w*":/i);
  });

  it("neither counts nor names a finding on another client's product under a policy of the same title", async () => {
    const mine = await seeded("Mine", ["Verification standard 2.11"]);
    const theirs = await seeded("Theirs", ["Verification standard 2.11", "Verification standard 1.1"]);
    const use = await read(mine.product.id, { policy: "Verification standard" });
    expect(use.findings).toBe(1);
    expect(JSON.stringify(use)).not.toContain(theirs.todo.ref);
    expect(use.sections.flatMap((s) => s.rules).find((r) => r.heading.startsWith("1.1"))!.cited).toBe(0);
  });

  it("starts from the policy's pass where one was stamped, and from a given day", async () => {
    const { product } = await seeded("Since", ["UX standard, \"A row says nothing twice\""]);
    await createDoc({ productId: product.id }, "UX standard", "## Principles\n### A row says nothing twice");
    await recordUxPass(product.id);
    const after = await read(product.id, { policy: "UX standard" });
    expect(after.sinceIs).toBe("the last UX pass");
    expect(after.findings).toBe(0);
    const given = await read(product.id, { policy: "UX standard", since: "2020-01-01T00:00:00Z" });
    expect(given.sinceIs).toBe("given");
    expect(given.sections[0].rules).toEqual([expect.objectContaining({ heading: "A row says nothing twice", cited: 1 })]);
  });

  /* AFK-6573: each rule's and section's length, and its growth against the policy as it stood at `since`. */
  it("gives each rule's and section's length and growth since the version at `since`", async () => {
    const { product } = await seeded("Growth", []);
    const doc = await createDoc({ productId: product.id }, "UX standard", "## Principles\n### A row says nothing twice\nEach fact once.\n### Nothing hides\nShown.\n## Words\nPlain.");
    await writtenLongAgo(doc.id);
    await updateDoc(doc.id, { content: "## Principles\n### A row says nothing twice\nEach fact once, on 3 Nov.\n### Ends are said\nSaid.\n## Words\nPlain." }, null);
    const use = await read(product.id, { policy: "UX standard", since: "2026-02-01T00:00:00Z" });
    expect(use.grownFrom).toMatchObject({ version: 1, first: false });
    const [principles, words] = use.sections;
    expect(principles).toMatchObject({ length: "## Principles\n### A row says nothing twice\nEach fact once, on 3 Nov.\n### Ends are said\nSaid.".length, grew: 9 });
    expect(principles.rules).toEqual([
      expect.objectContaining({ heading: "A row says nothing twice", length: "### A row says nothing twice\nEach fact once, on 3 Nov.".length, grew: 10 }),
      expect.objectContaining({ heading: "Ends are said", length: 23, grew: 23, new: true }),
    ]);
    expect(words).toMatchObject({ length: "## Words\nPlain.".length, grew: 0 });
    expect(words).not.toHaveProperty("new");
    // `since` before every version reads against the first, and says so.
    const early = await read(product.id, { policy: "UX standard", since: "2025-01-01T00:00:00Z" });
    expect(early.grownFrom).toMatchObject({ version: 1, first: true });
    expect(early.sections[0].rules[0].grew).toBe(10);
  });

  /* AFK-9071: each statement's length, growth and sentences, and the rules whose statement runs past one sentence. */
  it("gives each statement's length, growth and sentences, and lists the long ones in the policy's order", async () => {
    const { product } = await seeded("Statements", []);
    const doc = await createDoc({ productId: product.id }, "UX standard", "## Principles\n### A row says nothing twice\n> Each fact once.\n### Nothing hides\nShown.\n### Ends are said\n> Said. Twice.\n## Words\nPlain.");
    await writtenLongAgo(doc.id);
    await updateDoc(
      doc.id,
      { content: "## Principles\n### A row says nothing twice\n> Each fact once. A row names it, e.g. by ref.\n### Nothing hides\n> Nothing hides.\n### Ends are said\n> Said. Twice.\n### Words are plain\nPlain.\n## Words\nPlain." },
      null,
    );
    const use = await read(product.id, { policy: "UX standard", since: "2026-02-01T00:00:00Z" });
    const [row, hides, ends, plain] = use.sections[0].rules;
    expect(row).toMatchObject({ statementLength: "> Each fact once. A row names it, e.g. by ref.".length, statementGrew: " A row names it, e.g. by ref.".length, sentences: 2 });
    expect(hides).toMatchObject({ statementLength: "> Nothing hides.".length, statementGrew: "> Nothing hides.".length, sentences: 1 });
    expect(ends).toMatchObject({ statementGrew: 0, sentences: 2 });
    expect(plain).not.toHaveProperty("sentences");
    expect(plain).not.toHaveProperty("statementLength");
    expect(use.longStatements).toEqual(["A row says nothing twice", "Ends are said"]);
    expect(use.unstated).toEqual(["Words are plain"]);
  });

  /* AFK-12682: each section's prose, which no Verify is quoted, and its growth. */
  it("gives each section's prose length and growth, its Applies to: and record lines left out", async () => {
    const { product } = await seeded("Prose", []);
    const doc = await createDoc({ productId: product.id }, "UX standard", "Applies to: `src/**`\n## Principles\nRecord: [r](doc:r)\nA lead-in.\n### A row says nothing twice\n> Each fact once.\n## Pages\nApplies to: `src/app/**`\n### Drawn\n> Drawn.");
    await writtenLongAgo(doc.id);
    await updateDoc(
      doc.id,
      { content: "Applies to: `src/**`\n## Principles\nRecord: [r](doc:r)\nA lead-in.\n\n**Edges.** A requirement kept in prose.\n### A row says nothing twice\n> Each fact once.\n## Pages\nApplies to: `src/app/**`, `src/components/**`\n### Drawn\n> Drawn.\n## Terms\nA new section all prose." },
      null,
    );
    const use = await read(product.id, { policy: "UX standard", since: "2026-02-01T00:00:00Z" });
    // A section with no rule heading is flagged: a Verify is quoted it whole.
    expect(use.ruleless).toEqual(["Terms"]);
    expect(use.sections.map((s) => [s.heading, s.proseLength, s.proseGrew])).toEqual([
      ["Principles", "A lead-in.\n\n**Edges.** A requirement kept in prose.".length, "\n\n**Edges.** A requirement kept in prose.".length],
      // A part's wider Applies to: line is scope, not prose.
      ["Pages", 0, 0],
      ["Terms", "A new section all prose.".length, "A new section all prose.".length],
    ]);
    // `since` before every version reads against the first, the prose unchanged since.
    const fresh = await seeded("Prose unchanged", []);
    const unchanged = await read(fresh.product.id, { policy: "Verification standard", since: "2020-01-01T00:00:00Z" });
    expect(unchanged.sections.map((s) => [s.proseLength, s.proseGrew])).toEqual([[0, 0], [0, 0], [0, 0]]);
  });

  it("reads a statement unchanged since the first version as grown by nothing, and one sentence as not long", async () => {
    const { product } = await seeded("Unchanged", []);
    const use = await read(product.id, { policy: "Verification standard", since: "2020-01-01T00:00:00Z" });
    expect(use.grownFrom).toMatchObject({ first: true });
    const landed = use.sections[0].rules[0];
    expect(landed).toMatchObject({ heading: "1.1 The lander, on every landing", statementLength: "> Every landing runs the checks.".length, statementGrew: 0, sentences: 1 });
    expect(use.longStatements).toEqual([]);
  });

  it("matches a numbered rule by its number when its words change", async () => {
    const { product, policy } = await seeded("Renamed", []);
    await writtenLongAgo(policy.id);
    await updateDoc(policy.id, { content: STANDARD.replace("### 1.2 The Do's proof", "### 1.2 What a Do proves") }, null);
    const use = await read(product.id, { policy: "Verification standard", since: "2026-02-01T00:00:00Z" });
    const rule = use.sections[0].rules.find((r) => r.heading === "1.2 What a Do proves")!;
    expect(rule.grew).toBe("What a Do proves".length - "The Do's proof".length);
    expect(rule).not.toHaveProperty("new");
  });

  /* AFK-9071: the description names the statement fields and tells the pass to trim each long statement. */
  it("tells the pass to trim each statement in longStatements to one sentence, the rest into the rule's body", () => {
    const [tool] = ruleUseTools("any");
    expect(tool.description).toContain("`longStatements`: every rule whose statement holds more than one sentence");
    expect(tool.description).toContain("`statementLength`");
    expect(tool.description).toContain("`sentences`");
    expect(tool.description).toContain("each statement in `longStatements` is trimmed to one sentence of what the rule requires, the rest moved into the rule's body");
  });

  /* AFK-12682 */
  it("names the prose figures and tells the pass to move a requirement out of a section's prose", () => {
    const [tool] = ruleUseTools("any");
    expect(tool.description).toContain("`proseLength`");
    expect(tool.description).toContain("`proseGrew`");
    expect(tool.description).toContain("`ruleless`: every section with no rule heading, which a Verify is quoted whole");
    expect(tool.description).toContain("A Verify is quoted only each section's heading and record line and each rule's heading and statement, never a section's prose");
    expect(tool.description).toContain("a section whose prose holds a requirement, or that is in `ruleless`, has it moved into a rule with its statement");
  });

  it("refuses a title the product holds no policy by", async () => {
    const { product } = await seeded("None", []);
    await expect(read(product.id, { policy: "UX standard" })).rejects.toThrow(/no policy titled UX standard/);
  });
});

/* AFK-3348: the rule-use step goes to the tech lead for the Verification standard and the UX manager for the UX standard, and nowhere else. */
describe("the rule-use step in a role's pass", () => {
  it("is the tech lead's for the Verification standard and the UX manager's for the UX standard", () => {
    expect(ROLE_COPY.tech_lead.docShape).toContain(ruleUseStep("the Verification standard"));
    expect(ROLE_COPY.ux_manager.docShape).toContain(ruleUseStep("the UX standard"));
  });

  /* AFK-6573: the step weighs each rule's growth, and the owners are told where evidence goes, once each. */
  it("weighs growth, and tells both owners once where a rule's evidence goes", () => {
    expect(ruleUseStep("the UX standard")).toMatch(/how much it grew/);
    expect(ruleUseStep("the UX standard")).toMatch(/also answers what the rule grew/);
    expect(ruleUseStep("the UX standard")).toMatch(/A rule that grew is read for evidence that belongs in the record its section links/);
    expect(ruleUseStep("the UX standard")).toMatch(/each rule it lists as unstated gets its statement at the pass/);
    expect(ruleTextHolds("the UX standard")).toMatch(/^Every rule in the UX standard opens with its statement: a blockquote, the first thing under its heading/);
    // AFK-9071: a statement is one sentence, and each pass trims the long ones.
    expect(ruleTextHolds("the UX standard")).toMatch(/saying in one sentence what it requires, which is all a Verify is quoted of it/);
    expect(ruleTextHolds("the UX standard")).not.toMatch(/a sentence or two/);
    expect(ruleUseStep("the UX standard")).toMatch(/each statement in longStatements is cut to one sentence, the rest moved into its body/);
    // AFK-12682: no Verify is quoted a section's prose, so a requirement belongs in a rule, and each pass moves one out of prose.
    expect(ruleTextHolds("the UX standard")).toMatch(/A Verify is quoted none of a section's prose, so a requirement belongs in a rule with its statement, never in prose\./);
    expect(ruleUseStep("the UX standard")).toMatch(/each requirement in a section's prose \(proseGrew\) moved into a rule\./);
    for (const [seat, policy] of [["tech_lead", "the Verification standard"], ["ux_manager", "the UX standard"]] as const) {
      const shape = ROLE_COPY[seat].docShape!;
      expect(shape.split(ruleTextHolds(policy))).toHaveLength(2);
      expect(shape.match(/the record its section links/g)).toHaveLength(2);
    }
  });

  it("is not the Security lead's, nor said of the Quality register", () => {
    expect(ROLE_COPY.security_lead.docShape).not.toContain("read_rule_use");
    expect(ROLE_COPY.tech_lead.docShape!.match(/read_rule_use/g)).toHaveLength(1);
    expect(ROLE_COPY.tech_lead.docShape).not.toContain(ruleUseStep("the Quality register"));
    expect(ROLE_COPY.tech_lead.docShape).not.toContain(ruleUseStep("the Verification standard and the Quality register"));
    const register = ROLE_COPY.tech_lead.docShape!.slice(ROLE_COPY.tech_lead.docShape!.indexOf("The Quality register is"));
    expect(register).not.toMatch(/rule use|read_rule_use|no Verify cited|grew|the record its section links/);
    expect(ROLE_COPY.security_lead.docShape).not.toMatch(/grew|the record its section links/);
    expect(ROLE_COPY.tech_lead.docShape).not.toContain(ruleTextHolds("the Quality register"));
    // AFK-9071: the one-sentence words are the two owners' alone.
    for (const seat of ["tech_lead", "ux_manager"] as const) expect(ROLE_COPY[seat].docShape!.match(/longStatements/g)).toHaveLength(1);
    expect(register).not.toMatch(/longStatements|one sentence/);
    expect(ROLE_COPY.security_lead.docShape).not.toMatch(/longStatements|in one sentence what it requires/);
    // AFK-12682: the words on section prose are the two owners' alone, once each.
    for (const seat of ["tech_lead", "ux_manager"] as const) {
      expect(ROLE_COPY[seat].docShape!.match(/never in prose/g)).toHaveLength(1);
      expect(ROLE_COPY[seat].docShape!.match(/proseGrew/g)).toHaveLength(1);
    }
    expect(register).not.toMatch(/section's prose|proseLength|proseGrew/);
    expect(ROLE_COPY.security_lead.docShape).not.toMatch(/section's prose|proseLength|proseGrew/);
  });
});
