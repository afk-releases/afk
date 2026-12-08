import { describe, expect, it, vi } from "vitest";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createDoc, getDoc, setDocAccepted, signedDocFor } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { QUALITY_REGISTER_TITLE } from "@/lib/domain/sessions";
import { settlePendingAmendment } from "@/lib/amendments";
import { REGISTER_CELL_MAX, registerBreaches, registerShapeRefusal } from "./register-shape";
import { codeHealthTarget } from "./code-health/policies";
import { ROLE_COPY, firstDraftRule } from "./role-copy";
import { roleDocsTools } from "./tools/docs";
import type { ApprovePolicy } from "./session-channels";
import { signedDocAmendmentTools } from "./tools/signed-amendments";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * A Quality register keeps its shape on every write (AFK-3674): an opening,
 * one table of six columns, the `targets:` line and the pointer line. A
 * write may leave a breach that stood before it, never add one or grow one.
 */

/** A register as the brief asks, its Developer experience row naming two gating checks, `suite` and `e2e`. */
const REGISTER = [
  "The board's qualities: what each must stay within, what holds it before a change lands, what reads it in production, and who owns it.",
  "",
  "| # | Quality | Target | Held at landing by | Read in production by | Owner |",
  "|---|---|---|---|---|---|",
  "| Q1 | Page speed | First paint under 1 s at p95 on real data. | A real-sized seed (BRD-4) | Route timings (BRD-5) | Tech lead |",
  "| Q2 | Developer experience | A change's time to land, each gating check's passing time and lost runs (the targets: line); a fresh clone runs within 5 min; files stay under 2,000 lines. | None yet | The landing-speed reading (BRD-9) | Tech lead |",
  "",
  "targets: Q1 1 s p95; Q2 15 min landing p50; Q2 6 min suite p50; Q2 2% of suite runs lost; Q2 9 min e2e p50; Q2 3% of e2e runs lost",
  "",
  "**Not rows here, by pointer:** security is the Security standard; safe acts are the Ops policy; cost is pace.",
  "",
].join("\n");

const SECTION = "\n## The product boundary\n\nA rule, in full.\n";
const LONG = "x".repeat(REGISTER_CELL_MAX + 1);

/** The four breaches, each made on REGISTER, and what its refusal reads. */
const BREACHES: { name: string; old: string; new: string; reads: RegExp }[] = [
  { name: "a ## section", old: "cost is pace.\n", new: `cost is pace.\n${SECTION}`, reads: /stand outside .* starting "## The product boundary"/ },
  { name: "a row short of a cell", old: "| None yet | The landing-speed reading (BRD-9) | Tech lead |", new: "| None yet | The landing-speed reading (BRD-9) |", reads: /Q2 has no Owner cell/ },
  { name: "a long cell", old: "Route timings (BRD-5)", new: LONG, reads: /Q1's Read in production by cell runs to 201 characters, past the 200 a cell holds/ },
  { name: "an unread targets part", old: "Q1 1 s p95;", new: "Q1 1 s p95; Q3 2 s p95;", reads: /"Q3 2 s p95" sets no target/ },
];

describe("a Quality register's breaches", () => {
  it("finds none in a register written as the brief asks, two gating checks included", () => {
    expect(registerBreaches(REGISTER)).toEqual([]);
    expect(registerShapeRefusal(null, REGISTER)).toBeNull();
  });

  it("keys each breach, so a write is judged from before and after alone", () => {
    for (const b of BREACHES) {
      const refusal = registerShapeRefusal(REGISTER, REGISTER.replace(b.old, b.new));
      expect(refusal, b.name).toMatch(b.reads);
      expect(refusal).toMatch(/nothing was written/);
    }
    expect(registerBreaches(REGISTER.replace(/\ntargets:.*\n/, "\n")).map((b) => b.key)).toEqual(["targets"]);
    expect(registerBreaches(`# Quality register\n\n${REGISTER}`)[0]).toMatchObject({ key: "outside" });
    expect(registerBreaches(`${"An opening. ".repeat(60)}\n${REGISTER}`)[0]).toMatchObject({ key: "opening" });
    expect(registerBreaches(REGISTER.replace("| Owner |\n", "| Owner | Notes |\n")).map((b) => b.key)).toEqual(["table"]);
    expect(registerBreaches("rows").map((b) => b.key)).toEqual(["table", "targets"]);
  });

  it("lets a write leave an older breach no larger, and refuses one that grows it", () => {
    const broken = REGISTER.replace("Route timings (BRD-5)", LONG).replace("cost is pace.\n", `cost is pace.\n${SECTION}`);
    expect(registerShapeRefusal(broken, broken.replace("Page speed", "Speed"))).toBeNull();
    expect(registerShapeRefusal(broken, broken.replace(LONG, LONG.slice(1)))).toBeNull();
    expect(registerShapeRefusal(broken, broken.replace(SECTION, ""))).toBeNull();
    expect(registerShapeRefusal(broken, broken.replace(LONG, `${LONG}y`))).toMatch(/runs to 202 characters/);
    expect(registerShapeRefusal(broken, broken.replace("A rule, in full.", "A rule, in full, and more."))).toMatch(/stand outside/);
    // A renumbered row reads as new, so its long cell is held to the limit.
    expect(registerShapeRefusal(broken, broken.replace("| Q1 |", "| Q3 |"))).toMatch(/Q3's Read in production by cell/);
  });
});

async function call(tools: HarnessTool[], name: string, args: object): Promise<string> {
  return (await (tools.find((t) => t.name === name) as TextTool).run(args as never)) as string;
}

async function board(content = REGISTER) {
  const product = await createProduct(`Register shape ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "tech_lead", true);
  const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
  const register = await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, content);
  await setDocAccepted(register.id, true);
  const amend = signedDocAmendmentTools(product.id, lead.id, "tech_lead", "a cell to correct");
  const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
  const docs = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id, approve);
  return { product, lead, register, amend, docs, approve };
}

/** AFK-4645: the brief says where any product's register reads Q1 and Q2, on whatever surface the product has. */
describe("where the brief has a register read Q1 and Q2", () => {
  const brief = ROLE_COPY.tech_lead.docShape!;

  it("reads them at the edge: replayed journey steps at each release, probes in production, and nothing there for an app on people's devices", () => {
    expect(brief).toContain("Q1 and Q2 are read where a person meets the product, on any surface");
    expect(brief).toContain("at each release by its replayed journey steps");
    expect(brief).toContain("in production by its probes where it serves something");
    expect(brief).toContain("for an app only on people's devices, such as a till or a CLI, by release timings alone, so its Read in production by cell names them and says none yet for production");
  });
});

/** AFK-4480: a row is what a person using the product sees, in numbers, and a first draft is held to the same text. */
describe("what the brief says a register row's quality and target are", () => {
  const docShape = ROLE_COPY.tech_lead.docShape!;
  const brief = docShape.slice(docShape.indexOf("The Quality register is"), docShape.indexOf(firstDraftRule("Quality register")) + firstDraftRule("Quality register").length);

  it("covers a first draft of the register", () => {
    expect(docShape).toContain(firstDraftRule("Quality register"));
    expect(brief.endsWith(firstDraftRule("Quality register"))).toBe(true);
  });

  it("says a row is what a person sees, naming no part of how the product runs; those parts are Held and Read's", () => {
    expect(brief).toContain("A row is a quality as a person using the product sees it");
    expect(brief).toContain("A quality and its target never name a part of how the product runs, such as a process, a leader or a table");
    expect(brief).toContain("only the Held and Read cells name those, by their checks");
    expect(brief).toContain("Until you split it, a register keeps its Held at landing by and Read in production by columns too");
  });

  it("says a target gives its numbers, sized for growth, and that a growth check is Held's, not a target", () => {
    expect(brief).toContain("A target gives the threshold and, for a speed, the data size and load, sized for the product's growth");
    expect(brief).toContain("A check that a target holds as the data grows, such as counts flat from N to 3N, is a Held cell's, not a target");
    expect(brief).toContain("such as first paint under 1 s at p95 on 10,000 records at 50 requests a second");
    expect(brief).not.toMatch(/at p95;/);
  });

  it("says a row from an incident names what people lost, and the failed mechanism becomes a Verification standard rule", () => {
    expect(brief).toContain("A row from an incident names what people lost, and the mechanism that failed becomes a rule in the Verification standard");
  });
});

/** AFK-5235: every register has a Change reach row beside its Developer experience row, its four targets in the Target cell. */
describe("the Change reach row the brief asks of every register", () => {
  const brief = ROLE_COPY.tech_lead.docShape!;
  const sentence = brief.slice(brief.indexOf("Every register also has a Change reach row"), brief.indexOf("Every register also has a Code health row"));

  it("names the four measures at their targets, off the targets: line, and its reference row who holds and reads them", () => {
    expect(sentence).toContain("its targets in the Target cell, off the `targets:` line");
    expect(sentence).toContain('"Counting lazy imports, the largest cyclic group under 5% of modules and propagation cost under 6%"');
    expect(sentence).toContain("the median change reaching under 20% of the suite's time, and loading modules under 10% of it");
    // Who holds and reads it is the Quality reference's to say (AFK-7225).
    const reference = brief.slice(brief.indexOf("In the Change reach row, the Held at landing by cell"));
    expect(reference).toContain("names the product's own dependency check once its checks run one, and none yet for the rest");
    expect(reference).toContain("the codebase pass's Change reach look, which reads all four");
    expect(sentence).toContain("Propose it with file_trust where missing, as you do the Developer experience row, numbered after the last row");
    expect(brief).toContain("A register you draft includes all three rows.");
    expect(brief).toContain('one line of pointers opening "**Not rows here, by pointer:**"');
  });

  it("states no character cap, which the refusal names when it trips", () => {
    expect(sentence).not.toMatch(/\b200\b|characters/);
  });

  it("fits a cell each, so a register holding both rows keeps its shape", () => {
    const row =
      "| Q3 | Change reach | Counting lazy imports, the largest cyclic group under 5% of modules and propagation cost under 6%. The median change reaches under 20% of the suite's time; loading modules under 10% of it. | None yet | The codebase pass's Change reach look | Tech lead |";
    const both = REGISTER.replace("| Tech lead |\n\ntargets:", `| Tech lead |\n${row}\n\ntargets:`);
    expect(both).toContain(row);
    expect(registerBreaches(both)).toEqual([]);
  });
});

/** AFK-10371: drafted from the brief, the Developer experience row's Target ran past a cell while it said only that the cell lists its parts. */
describe("the Developer experience row's example", () => {
  it("names the row's parts in a few words that fit a cell", () => {
    const brief = ROLE_COPY.tech_lead.docShape!;
    const example = /the Target cell names those parts in a few words, such as "([^"]+)"/.exec(brief)?.[1];
    expect(example).toBeDefined();
    expect(example!.length).toBeLessThanOrEqual(REGISTER_CELL_MAX);
    const row = `| Q2 | Developer experience | ${example} | Tech lead |`;
    const split = "Fixture's qualities.\n\n| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Page speed | First content under 1 s at p95. | Tech lead |\n" + `${row}\n\ntargets: Q1 1 s p95; Q2 1 s p95; Q5 1% of a route's requests\n\n**Not rows here, by pointer:** the Quality reference.\n`;
    expect(registerBreaches(split)).toEqual([]);
  });
});

/** AFK-10371: every register has a Code health row, its target the share of new or changed functions landed without a smell. */
describe("the Code health row the brief asks of every register", () => {
  const brief = ROLE_COPY.tech_lead.docShape!;
  const sentence = brief.slice(brief.indexOf("Every register also has a Code health row"), brief.indexOf("A register you draft includes all three rows."));
  const target = "98% of new or changed functions landed each week carry no Code health smell, an explained one counted as a miss";

  it("names its target, off the targets: line, proposed with file_trust where missing, and its reference row who holds and reads it", () => {
    expect(sentence).toContain(`its Quality cell exactly "Code health", its Target "${target}", off the \`targets:\` line`);
    expect(sentence).toContain("Propose it with file_trust where missing, numbered after the last row");
    const reference = brief.slice(brief.indexOf("In the Code health row, the Held at landing by cell"));
    const names = ["afk's code-health reading before each Verify round", "the lander's `code-health` run on every landing", "Metrics' Code health section", "the codebase pass's Code health look"];
    expect(names.filter((name) => !reference.includes(name))).toEqual([]);
  });

  it("states no character cap, which the refusal names when it trips", () => {
    expect(sentence).not.toMatch(/\b200\b|characters/);
  });

  it("fits a cell, and Metrics reads its target from it", () => {
    const row = `| Q3 | Code health | ${target}. | Tech lead |`;
    const split = "Fixture's qualities.\n\n| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Page speed | First content under 1 s at p95. | Tech lead |\n" + `${row}\n\ntargets: Q1 1 s p95; Q2 1 s p95; Q5 1% of a route's requests\n\n**Not rows here, by pointer:** the Quality reference.\n`;
    expect(registerBreaches(split)).toEqual([]);
    expect(codeHealthTarget(split)).toBe(0.98);
    const full = `| Q3 | Code health | ${target}. | afk's code-health reading before each Verify round; the lander's \`code-health\` run | Metrics' Code health section; the codebase pass's Code health look | Tech lead |`;
    const both = REGISTER.replace("| Tech lead |\n\ntargets:", `| Tech lead |\n${full}\n\ntargets:`);
    expect(both).toContain(full);
    expect(registerBreaches(both)).toEqual([]);
  });
});

describe("every write to a Quality register keeps its shape (AFK-3674)", () => {
  it("file_trust refuses each breach, filing nothing", async () => {
    const { amend } = await board();
    for (const b of BREACHES) {
      await expect(call(amend, "file_trust", { title: b.name, body: "why", old_string: b.old, new_string: b.new }), b.name).rejects.toThrow(b.reads);
    }
    expect(await call(amend, "file_trust", { title: "Q1 read by its stalls", body: "why", old_string: "Route timings (BRD-5)", new_string: "Route timings and stalls (BRD-5)" })).toMatch(/"ref"/);
  });

  it("draft_amendment refuses each breach on a change and on a first draft", async () => {
    const { amend } = await board();
    const filed = JSON.parse(await call(amend, "file_trust", { title: "Q1", body: "why", old_string: "Page speed", new_string: "Speed" }));
    for (const b of BREACHES) {
      await expect(call(amend, "draft_amendment", { trust: filed.ref, old_string: b.old, new_string: b.new }), b.name).rejects.toThrow(b.reads);
    }
  });

  it("refuses each breach in a first draft, at create_doc and at its redraft, and files one written as the brief asks", async () => {
    const product = await createProduct(`Register first ${Math.random().toString(36).slice(2)}`);
    const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
    const docs = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id, vi.fn<ApprovePolicy>(async () => ({ approved: true })));
    const amend = signedDocAmendmentTools(product.id, lead.id, "tech_lead", "a first draft");
    for (const b of BREACHES) {
      await expect(call(docs, "create_doc", { title: QUALITY_REGISTER_TITLE, content: REGISTER.replace(b.old, b.new) }), b.name).rejects.toThrow(b.reads);
    }
    const filed = JSON.parse(await call(docs, "create_doc", { title: QUALITY_REGISTER_TITLE, content: REGISTER }));
    expect(filed).toMatchObject({ written: false, firstDraft: expect.any(String) });
    for (const b of BREACHES) {
      await expect(call(amend, "draft_amendment", { trust: filed.firstDraft, content: REGISTER.replace(b.old, b.new) }), b.name).rejects.toThrow(b.reads);
    }
    expect(await settlePendingAmendment(filed.amendment, "accepted", null, null)).toMatchObject({ outcome: "accepted" });
    expect((await getDoc((await signedDocFor(product.id, "tech_lead"))!.id))!.content).toBe(REGISTER);
  });

  it("settles unwritten an amendment drafted before the register moved, once it would grow a cell past the limit (AFK-10265)", async () => {
    const { register, amend } = await board();
    const pad = (n: number) => "y".repeat(n);
    // Q1's Read in production by cell is 21 characters; each amendment adds to it, together past the limit.
    const a = JSON.parse(await call(amend, "file_trust", { title: "A", body: "why", old_string: "Route timings (BRD-5)", new_string: `Route timings (BRD-5) ${pad(100)}` }));
    const b = JSON.parse(await call(amend, "file_trust", { title: "B", body: "why", old_string: "Route timings (BRD-5)", new_string: `${pad(100)} Route timings (BRD-5)` }));
    const pendingA = (await pendingAmendmentFor((await getTodo(a.ref))!.id))!;
    const pendingB = (await pendingAmendmentFor((await getTodo(b.ref))!.id))!;
    expect(await settlePendingAmendment(pendingB.id, "accepted", null, null)).toMatchObject({ outcome: "accepted" });
    // B's Accept settles A at once, judged by the same shape rule, so A's own Accept finds nothing waiting.
    expect(await getAmendment(pendingA.id)).toMatchObject({ outcome: "refused", answeredBy: null });
    expect(await settlePendingAmendment(pendingA.id, "accepted", null, null)).toBeNull();
    expect((await getAmendment(pendingA.id))!.note).toMatch(/Q1's Read in production by cell runs to 223 characters, past the 200/);
    expect((await getDoc(register.id))!.content).toBe(REGISTER.replace("Route timings (BRD-5)", `${pad(100)} Route timings (BRD-5)`));
  });

  it("refuses each breach through edit_doc and an update_doc rewrite before any card is raised", async () => {
    const { register, docs, approve } = await board();
    for (const b of BREACHES) {
      await expect(call(docs, "edit_doc", { doc_id: register.id, old_string: b.old, new_string: b.new }), b.name).rejects.toThrow(b.reads);
      await expect(call(docs, "update_doc", { doc_id: register.id, content: REGISTER.replace(b.old, b.new) }), b.name).rejects.toThrow(b.reads);
    }
    expect(approve).not.toHaveBeenCalled();
    expect((await getDoc(register.id))!.content).toBe(REGISTER);
    await call(docs, "edit_doc", { doc_id: register.id, old_string: "Page speed", new_string: "Speed" });
    expect(approve).toHaveBeenCalledTimes(1);
    expect((await getDoc(register.id))!.content).toBe(REGISTER.replace("Page speed", "Speed"));
  });

  it("holds an update_doc rename onto the register's title as a register with nothing before it, and lets a rename off it pass", async () => {
    const { product, register, docs, approve } = await board();
    await call(docs, "update_doc", { doc_id: register.id, title: "Old register" });
    expect(approve).toHaveBeenCalledTimes(1);
    const notes = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Register notes", "rows");
    for (const b of BREACHES) {
      await expect(call(docs, "update_doc", { doc_id: notes.id, title: QUALITY_REGISTER_TITLE, content: REGISTER.replace(b.old, b.new) }), b.name).rejects.toThrow(b.reads);
    }
    await expect(call(docs, "update_doc", { doc_id: notes.id, title: QUALITY_REGISTER_TITLE })).rejects.toThrow(/no table/);
    await call(docs, "update_doc", { doc_id: notes.id, title: QUALITY_REGISTER_TITLE, content: REGISTER });
    expect((await getDoc(notes.id))!).toMatchObject({ title: QUALITY_REGISTER_TITLE, content: REGISTER });
  });

  it("holds no other signed document to the register's shape", async () => {
    const { product, docs } = await board();
    const standard = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "1. Rule.");
    await setDocAccepted(standard.id, true);
    await call(docs, "edit_doc", { doc_id: standard.id, old_string: "1. Rule.", new_string: `1. Rule.\n${SECTION}` });
    expect((await getDoc(standard.id))!.content).toContain("## The product boundary");

  });
});
