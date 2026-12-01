import { describe, expect, it } from "vitest";
import { roleDocsTools } from "./docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import type { HarnessTool, TextTool } from "../harness-tool";

/* AFK-6573: a write to a policy that adds a date, a commit id or an "until" clause to a rule's text is warned, never refused; a write to its record never is. AFK-9071: so is a write that adds a sentence to a rule's statement. */

const STANDARD = ["## Proof every change carries", "", "### 1.2 The Do's proof", "", "A Do proves its change.", "", "## Pages", "Applies to: `src/app/**`", "", "### 2.7 A page's reads", "", "Reads are budgeted."].join("\n");

function tool(tools: HarnessTool[], name: string): TextTool {
  return tools.find((t) => t.name === name) as TextTool;
}

let n = 0;

async function techLead() {
  const product = await createProduct(`Evidence ${++n}`);
  const lead = await createSession("product", product.id, "The tech lead", "tech_lead");
  const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id);
  const make = async (title: string, content: string) => JSON.parse(await tool(tools, "create_doc").run({ title, content } as never)) as { id: string };
  const edit = async (doc_id: string, old_string: string, new_string: string) =>
    JSON.parse(await tool(tools, "edit_doc").run({ doc_id, old_string, new_string } as never)) as { evidenceWarning?: string; updatedAt?: string };
  const update = async (doc_id: string, content: string) => JSON.parse(await tool(tools, "update_doc").run({ doc_id, content } as never)) as { evidenceWarning?: string };
  return { make, edit, update };
}

describe("evidence added to a policy's rule", () => {
  it.each([
    ["a date", "A Do proves its change. On 3 Nov 2026 one didn't.", /a date to the rule "The Do's proof"/],
    ["a commit id", "A Do proves its change, since afk 4e6c4ca.", /a commit id to the rule "The Do's proof"/],
    ["an until clause", "A Do proves its change until AFK-6574 lands.", /an "until" clause to the rule "The Do's proof"/],
  ])("warns at edit_doc on %s, writing the edit all the same", async (_, text, said) => {
    const { make, edit } = await techLead();
    const policy = await make("Verification standard", STANDARD);
    const got = await edit(policy.id, "A Do proves its change.", text);
    expect(got.updatedAt).toBeDefined();
    expect(got.evidenceWarning).toMatch(said);
    expect(got.evidenceWarning).toMatch(/go in the record its section links/);
    expect(got.evidenceWarning).not.toMatch(/\d/);
  });

  it("warns at update_doc too", async () => {
    const { make, update } = await techLead();
    const policy = await make("Verification standard", STANDARD);
    const got = await update(policy.id, STANDARD.replace("Reads are budgeted.", "Reads are budgeted (11 Nov)."));
    expect(got.evidenceWarning).toMatch(/a date to the rule "A page's reads"/);
  });

  it("says nothing of a write that adds only words, or of a write to the record", async () => {
    const { make, edit } = await techLead();
    const policy = await make("Verification standard", STANDARD);
    expect(await edit(policy.id, "A Do proves its change.", "A Do proves its change, and says how.")).not.toHaveProperty("evidenceWarning");
    const record = await make("Verification standard record: Proof every change carries", "## Cases\n\n### 1.2 The Do's proof\n\nNone yet.");
    expect(await edit(record.id, "None yet.", "On 3 Nov 2026, afk 4e6c4ca, until AFK-6574 lands.")).not.toHaveProperty("evidenceWarning");
  });
});

describe("a sentence added to a policy rule's statement", () => {
  const STATED = STANDARD.replace("A Do proves its change.", "> A Do proves its change.\n\nIt says where.");

  it("warns at edit_doc, writing the edit all the same, and names no figure", async () => {
    const { make, edit } = await techLead();
    const policy = await make("Verification standard", STATED);
    const got = await edit(policy.id, "> A Do proves its change.", "> A Do proves its change. It says where.");
    expect(got.updatedAt).toBeDefined();
    expect(got.evidenceWarning).toMatch(/a sentence to the statement of the rule "The Do's proof"/);
    expect(got.evidenceWarning).toMatch(/one sentence of what the rule requires/);
    expect(got.evidenceWarning).not.toMatch(/\d/);
  });

  it("says nothing of a reworded statement or a sentence added to the body", async () => {
    const { make, edit } = await techLead();
    const policy = await make("Verification standard", STATED);
    expect(await edit(policy.id, "> A Do proves its change.", "> A Do proves its change on a copy, e.g. a pinned one.")).not.toHaveProperty("evidenceWarning");
    expect(await edit(policy.id, "It says where.", "It says where. A Verify reads it.")).not.toHaveProperty("evidenceWarning");
  });
});
