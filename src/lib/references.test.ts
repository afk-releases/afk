import { describe, expect, it, vi } from "vitest";
import { createDoc, getDoc, policyDocsFor, setDocAccepted, signedDocFor } from "@/lib/store/bound/docs";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { ARCHITECTURE_REFERENCE_TITLE, ARCHITECTURE_TITLE, QUALITY_REFERENCE_TITLE, QUALITY_REGISTER_TITLE } from "./domain/sessions";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { citedWithReference, readArchitecture } from "./architecture";
import { policiesBlock } from "./policies";
import { readQualityTargets } from "./quality-targets";
import { qualityReferenceRefusal, referenceBreaches, registerBreaches, registerNumbers } from "./register-shape";
import { ROLE_COPY } from "./role-copy";
import { roleDocsTools, todoDocsTools } from "./tools/docs";
import { ARCHITECT_KICKOFF_TASK, ARCHITECT_KICKOFF_UNMANAGED_TASK, architectDriftTask, isPlatformPrompt } from "./wakes";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * The architect's Architecture reference and the tech lead's Quality
 * reference (AFK-7225): role documents beside the signed ones, written only
 * by their role, parking no card, and held where they disagree by the
 * signed document.
 */

let n = 0;

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await tool(tools, name).run(args as never));

async function aProduct(): Promise<Product> {
  const p = await createProduct(`Referenced ${++n} ${Math.random().toString(36).slice(2)}`);
  await setProductRole(p.id, "architect", true);
  // Accepted, so the architect acts beyond its baseline.
  await setDocAccepted((await createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, "views")).id, true);
  return await setProductRole(p.id, "tech_lead", true);
}

async function role(product: Product, job: RoleJob, approve?: Parameters<typeof roleDocsTools>[2]) {
  const session = await createSession("product", product.id, `The ${job}`, job);
  return roleDocsTools({ productId: product.id, roleJob: job }, session.id, approve);
}

/** A register split from its reference: four columns, the targets: line and the pointer line. */
const SPLIT_REGISTER = [
  "The board's qualities, each with its target and owner; what holds and reads each is in the Quality reference.",
  "",
  "| # | Quality | Target | Owner |",
  "|---|---|---|---|",
  "| Q1 | Page speed | First paint under 1 s at p95 on real data. | Tech lead |",
  "| Q2 | Developer experience | A change's time to land and each gating check's passing time (the targets: line). | Tech lead |",
  "",
  "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day",
  "",
  "**Not rows here, by pointer:** what holds and reads each row is the Quality reference; security is the Security standard.",
  "",
].join("\n");

const REFERENCE = [
  "What holds each quality of the register at landing, and what reads it in production.",
  "",
  "| # | Held at landing by | Read in production by |",
  "|---|---|---|",
  "| Q1 | A real-sized seed (BRD-4) | Route timings (BRD-5) |",
  "| Q2 | The lander's long-file finding | The landing-speed reading (BRD-9) |",
  "",
].join("\n");

const REFERENCES: { job: RoleJob; title: string; who: string }[] = [
  { job: "architect", title: ARCHITECTURE_REFERENCE_TITLE, who: "architect" },
  { job: "tech_lead", title: QUALITY_REFERENCE_TITLE, who: "tech lead" },
];

describe.each(REFERENCES)("who writes the $title", ({ job, title, who }) => {
  const content = job === "tech_lead" ? REFERENCE : "| Alias | Evidence |\n|---|---|\n| web | `image:app/Dockerfile` |";

  it("lands its role's among its own documents, even where it names the product, and parks no card", async () => {
    const product = await aProduct();
    if (job === "tech_lead") await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, SPLIT_REGISTER);
    const approve = vi.fn(async () => ({ approved: true }));
    const tools = await role(product, job, approve);
    const made = await call(tools, "create_doc", { title, content, product_id: product.id });
    expect(await getDoc(made.id)).toMatchObject({ productId: product.id, roleJob: job, title, acceptedAt: null });
    const was = job === "tech_lead" ? "Route timings (BRD-5)" : "`image:app/Dockerfile`";
    await call(tools, "edit_doc", { doc_id: made.id, old_string: was, new_string: `${was}, read weekly` });
    await call(tools, "update_doc", { doc_id: made.id, content: `${(await getDoc(made.id))!.content}\nRewritten.\n` });
    expect(approve).not.toHaveBeenCalled();
    expect((await getDoc(made.id))!.acceptedAt).toBeNull();
  });

  it("refuses every other session a create, a rename onto the title or a move onto the product", async () => {
    const product = await aProduct();
    const refused = `only this product's ${who} writes its ${title}`;
    const todo = await createTodo(product.id, "Some work", { creator: "human" });
    const doing = await createSession("todo", todo.id, `do ${todo.ref}`, "do");
    const doTools = await todoDocsTools(product.id, todo.id, doing.id);
    await expect(call(doTools, "create_doc", { title, content, product_id: product.id })).rejects.toThrow(refused);

    const otherRole: RoleJob = job === "architect" ? "tech_lead" : "architect";
    await expect(call(await role(product, otherRole), "create_doc", { title, content })).rejects.toThrow(refused);
    await expect(call(await role(product, "ops_manager"), "create_doc", { title, content })).rejects.toThrow(refused);

    const notes = await call(doTools, "create_doc", { title: "Notes", content: "x", product_id: product.id });
    await expect(call(doTools, "update_doc", { doc_id: notes.id, title })).rejects.toThrow(refused);
    expect((await getDoc(notes.id))!.title).toBe("Notes");

    const attached = await call(doTools, "create_doc", { title, content: "x", todo_id: todo.id });
    await expect(call(doTools, "move_doc", { doc_id: attached.id, product_id: product.id })).rejects.toThrow(refused);

    // Not even the role makes one in the tree by a rename: only its own document carries the title.
    const tree = await createDoc({ productId: product.id }, "Names", "x", "", null, "");
    await expect(call(await role(product, job), "update_doc", { doc_id: tree.id, title })).rejects.toThrow(refused);
  });

  it("is refused to the same role on another product", async () => {
    const product = await aProduct();
    const other = await aProduct();
    await expect(call(await role(other, job), "create_doc", { title, content, product_id: product.id })).rejects.toThrow(`only this product's ${who}`);
  });
});

describe("the Quality register's two tables", () => {
  it("passes a register split to four columns as it passes the six", () => {
    expect(registerBreaches(SPLIT_REGISTER)).toEqual([]);
    expect(registerNumbers(SPLIT_REGISTER)).toEqual(["Q1", "Q2"]);
  });

  it("refuses any other table, and holds a split register's rows to its four cells", () => {
    const five = SPLIT_REGISTER.replace("| # | Quality | Target | Owner |\n|---|---|---|---|", "| # | Quality | Target | Held at landing by | Owner |\n|---|---|---|---|---|");
    expect(registerBreaches(five).map((b) => b.key)).toContain("table");
    const short = SPLIT_REGISTER.replace("| Q1 | Page speed | First paint under 1 s at p95 on real data. | Tech lead |", "| Q1 | Page speed | First paint under 1 s at p95 on real data. |");
    expect(registerBreaches(short).map((b) => b.what)).toContain("Q1 has no Owner cell");
  });
});

describe("a Quality reference's shape", () => {
  it("finds none in a reference written as the brief asks", () => {
    expect(referenceBreaches(REFERENCE, ["Q1", "Q2"])).toEqual([]);
  });

  it("refuses a row for a number the register lacks, and a second row for one it has", () => {
    const stray = `${REFERENCE.trimEnd()}\n| Q3 | None yet | None yet |\n`;
    expect(qualityReferenceRefusal(REFERENCE, stray, SPLIT_REGISTER)).toMatch(/Q3 is no row of the Quality register/);
    const twice = `${REFERENCE.trimEnd()}\n| Q1 | None yet | None yet |\n`;
    expect(qualityReferenceRefusal(REFERENCE, twice, SPLIT_REGISTER)).toMatch(/Q1 has two rows/);
    // With no register there is no number to name.
    expect(qualityReferenceRefusal(null, REFERENCE, null)).toMatch(/Q1 is no row of the Quality register/);
  });

  it("refuses a quality, a target or an owner of its own, as a column or a second table", () => {
    for (const column of ["Quality", "Target", "Owner"]) {
      const widened = REFERENCE.replace("| # | Held at landing by | Read in production by |\n|---|---|---|", `| # | ${column} | Held at landing by | Read in production by |\n|---|---|---|---|`);
      expect(qualityReferenceRefusal(REFERENCE, widened, SPLIT_REGISTER)).toMatch(/a quality, its target and its owner are the register's/);
    }
    const second = `${REFERENCE}\n| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Speed | 2 s | Me |\n`;
    expect(qualityReferenceRefusal(REFERENCE, second, SPLIT_REGISTER)).toMatch(/a second table/);
  });

  it("lets a write leave a row the register has since dropped, and refuses one that adds another", () => {
    const one = SPLIT_REGISTER.replace(/\| Q2 \|.*\n/, "");
    expect(qualityReferenceRefusal(REFERENCE, REFERENCE.replace("BRD-4", "BRD-44"), one)).toBeNull();
    expect(qualityReferenceRefusal(REFERENCE, `${REFERENCE.trimEnd()}\n| Q3 | None yet | None yet |\n`, one)).toMatch(/Q3 is no row/);
  });

  it("is held at create_doc, edit_doc and update_doc, against the register as it stands", async () => {
    const product = await aProduct();
    const tools = await role(product, "tech_lead");
    await expect(call(tools, "create_doc", { title: QUALITY_REFERENCE_TITLE, content: REFERENCE })).rejects.toThrow(/Q1 is no row of the Quality register/);
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, SPLIT_REGISTER);
    const made = await call(tools, "create_doc", { title: QUALITY_REFERENCE_TITLE, content: REFERENCE });
    await expect(call(tools, "edit_doc", { doc_id: made.id, old_string: "| Q2 |", new_string: "| Q9 |" })).rejects.toThrow(/Q9 is no row/);
    await expect(call(tools, "update_doc", { doc_id: made.id, content: REFERENCE.replace("| # |", "| # | Owner |").replace("|---|", "|---|---|") })).rejects.toThrow(
      /a quality, its target and its owner are the register's/,
    );
    expect((await getDoc(made.id))!.content).toBe(REFERENCE);
  });
});

describe("the targets delivery gate", () => {
  it("reads targets: from the signed register alone, whatever the reference says", async () => {
    const product = await aProduct();
    const register = await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, SPLIT_REGISTER);
    await setDocAccepted(register.id, true);
    await call(await role(product, "tech_lead"), "create_doc", { title: QUALITY_REFERENCE_TITLE, content: `${REFERENCE}\ntargets: Q1 9 s p95; Q2 9 s p95; Q5 9% of a route's requests in a day\n` });
    const read = await readQualityTargets(product.id);
    expect(read).toMatchObject({ ok: true });
    expect(JSON.stringify(read)).toContain("1000");
    expect(JSON.stringify(read)).not.toContain("9000");
    expect((await signedDocFor(product.id, "tech_lead"))!.id).toBe(register.id);
  });
});

describe("where a briefing lists the policies", () => {
  it("names the Quality reference beside the Quality register, and says the register holds", async () => {
    const product = await aProduct();
    const register = await createDoc({ productId: product.id, roleJob: "tech_lead" }, QUALITY_REGISTER_TITLE, SPLIT_REGISTER);
    expect((await policyDocsFor(product.id)).find((p) => p.id === register.id)!.reference).toBeUndefined();
    const made = await call(await role(product, "tech_lead"), "create_doc", { title: QUALITY_REFERENCE_TITLE, content: REFERENCE });
    // A tree document under the title is no reference.
    await createDoc({ productId: product.id }, QUALITY_REFERENCE_TITLE, "notes");
    const policies = await policyDocsFor(product.id);
    expect(policies.map((p) => p.title)).not.toContain(QUALITY_REFERENCE_TITLE);
    expect(policies.find((p) => p.id === register.id)).toMatchObject({ content: SPLIT_REGISTER, reference: { id: made.id, title: QUALITY_REFERENCE_TITLE } });
    const block = policiesBlock(policies).join("\n");
    expect(block).toContain(`- ${QUALITY_REGISTER_TITLE} (doc_id: ${register.id}, the tech lead's)`);
    expect(block).toContain(
      `  - Beside it: its ${QUALITY_REFERENCE_TITLE} (doc_id: ${made.id}), what holds each of its qualities at landing and what reads it in production. Read both; where they disagree, the ${QUALITY_REGISTER_TITLE} holds.`,
    );
  });
});

describe("the architect's keys", () => {
  it("counts a key cited in either document, plainly or as planned", () => {
    const views = readArchitecture("| Alias | Name | What it is | Edge |\n|---|---|---|---|\n| web | Web | the site | — |\n\n`image:app/Dockerfile`");
    const both = citedWithReference(views, "| Alias | Evidence |\n|---|---|\n| web | `workload:app/k8s.yaml#Deployment/web` |\n\n`planned: image:app/api/Dockerfile by AFK-1`");
    expect(both.cited).toEqual(["image:app/Dockerfile", "workload:app/k8s.yaml#Deployment/web", "image:app/api/Dockerfile"]);
    expect(both.planned).toEqual({ "image:app/api/Dockerfile": "AFK-1" });
    expect(citedWithReference(views, null).cited).toEqual(["image:app/Dockerfile"]);
  });

  it("reads no evidence from a table whose header names no Evidence column", () => {
    const views = readArchitecture("```mermaid\nC4Container\n  Container(web, \"Web\", \"nginx\")\n```\n\n| Alias | Name | What it is | Edge |\n|---|---|---|---|\n| web | Web | the site | — |");
    expect(views.evidence).toEqual({});
    expect(views.described).toEqual({ web: "the site" });
  });
});

describe("the two briefs", () => {
  const architect = ROLE_COPY.architect.docShape!;
  const tech = ROLE_COPY.tech_lead.docShape!;

  it("has the architect keep evidence and Counted, not drawn in its reference, keyed by alias, and the views signed", () => {
    expect(architect).toContain("| Alias | Name | What it is | Edge |.");
    expect(architect).not.toContain("| Alias | Name | What it is | Edge | Evidence |");
    expect(architect).toContain("The elements, lines, relationships and Edge cells of the views are signed.");
    expect(architect).toContain(`they go in a document of your own titled ${ARCHITECTURE_REFERENCE_TITLE} (AFK-7225), as a table | Alias | Evidence |, one row an element, by its alias, then a section **Counted, not drawn**`);
    expect(architect).toContain("Only you write the reference, which parks no card");
    expect(architect).toContain("The weekly check, check_views and the Verify's shape gate count a key cited in either document");
    expect(architect).toContain(ARCHITECTURE_TITLE);
  });

  it("has the tech lead keep the Target rules in the register and the Held and Read rules in its reference", () => {
    const reference = tech.slice(tech.indexOf(`What holds and reads each quality goes in a document of your own titled ${QUALITY_REFERENCE_TITLE}`));
    const register = tech.slice(0, tech.indexOf("What holds and reads each quality goes in"));
    expect(register).toContain("one table (#, Quality, Target, Owner)");
    expect(register).toContain(`which links your ${QUALITY_REFERENCE_TITLE}`);
    expect(register).toContain("In this row, the Target cell names those parts in a few words, such as \"Landing, check times and lost runs on the targets: line; a fresh clone runnable in 5 min; no file past 2,000 lines\", and the landing and check figures go on the `targets:` line only");
    expect(register).toContain("its targets in the Target cell, off the `targets:` line");
    expect(register).toContain("The targets delivery gate reads the signed register's `targets:` line alone.");
    for (const moved of ["that check's todo, or none yet", "long-file finding", "read_landing_speed", "dependency check", "Change reach look", "replayed journey steps"]) {
      expect(register).not.toContain(moved);
      expect(reference).toContain(moved);
    }
    expect(reference).toContain("one table, | # | Held at landing by | Read in production by |, one row for each numbered quality of the register, naming no quality, target or owner of its own");
    expect(reference).toContain("Only you write it, and writing it parks no card");
  });

  it("says in both that the signed document holds where its reference disagrees", () => {
    expect(architect).toContain("where the two disagree, the signed Architecture holds, and you correct the reference");
    expect(tech).toContain("Where the reference disagrees with the register, the signed register holds, and you correct the reference");
  });
});

describe("the architect's wakes", () => {
  it("has the kick-off write evidence and Counted, not drawn into the reference, and still knows the kick-off as it read before", () => {
    for (const task of [ARCHITECT_KICKOFF_TASK, ARCHITECT_KICKOFF_UNMANAGED_TASK]) {
      expect(String(task)).toContain("Write each element's evidence, the keys read_shape gives, keyed by its alias, and the keys Counted, not drawn in your Architecture reference with create_doc, which parks no card: every key cited in one of the two.");
      expect(String(task)).not.toContain("with the keys read_shape gives as evidence");
    }
    const before =
      "You have just been switched on, and this product has no accepted Architecture, so you hold nothing up and ask no one. Draw it as it stands: read with read_shape what its repos and afk's store show it runs, and read the product's documents (list_docs, search_docs), especially any that already describe its shape. Then write the Architecture with create_doc, in the form your briefing gives: three views in Mermaid's C4 syntax, each element typed with a stable alias, and under each view a table of its elements with the keys read_shape gives as evidence, every key cited somewhere.";
    // As it read before AFK-5354 kept edge marks out of the diagrams, then before AFK-7225.
    const before5354 = String(ARCHITECT_KICKOFF_TASK)
      .replace(" Draw only what a reader needs to see the shape: most keys are evidence on an element already drawn, or are counted, not drawn.", "")
      .replace(", once, in the Context or Containers table that draws it,", ",")
      .replace(" The Deployment table's Edge cells read —, and no diagram carries an edge mark, kind or seam.", "");
    expect(isPlatformPrompt(before5354)).toBe(true);
    expect(isPlatformPrompt(before5354.replace(/^.*?Then write the Architecture.*?every key cited in one of the two\./, before))).toBe(true);
  });

  it("has a drift that only moves evidence written into the reference, and an element's change filed as an amendment", () => {
    const task = String(architectDriftTask({ gone: ["image:app/Dockerfile"], undrawn: ["image:app/api/Dockerfile"] }));
    expect(task).toContain("cited nowhere in the Architecture or its reference");
    expect(task).toContain("Cited by the Architecture or its reference and gone from the reading");
    expect(task).toContain("A new key goes under *Counted, not drawn* in your Architecture reference, with edit_doc, which parks no card, unless it adds an element or a line a reader needs");
    expect(task).toContain("an element's evidence is the reference's too");
    expect(task).toContain("Where an element, a line or an Edge cell changes, draft one amendment with file_trust");
  });
});
