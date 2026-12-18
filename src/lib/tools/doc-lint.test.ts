import { describe, expect, it } from "vitest";
import { todoDocsTools } from "./docs";
import { docLintTools } from "./doc-lint";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { docLinkIds, historyCounts, lintDocs } from "@/lib/doc-lint";
import type { HarnessTool, TextTool } from "../harness-tool";

/** The document lint (AFK-1973): the warning at write, and lint_docs over a tree. */

function run(tools: HarnessTool[], name: string, args: object): Promise<string> {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return Promise.resolve().then(() => (found as TextTool).run(args as never));
}

const GONE = "0b0e0c0d-0000-4000-8000-000000000000";
let n = 0;

async function aTodo() {
  const product = await createProduct(`Linted ${++n}`, { todoPrefix: "LNT" });
  const todo = await createTodo(product.id, "Write the docs", BY_HUMAN);
  return { product, todo, tools: await todoDocsTools(product.id, todo.id) };
}

describe("doc: links at write", () => {
  it("create_doc, update_doc and edit_doc warn about a link to no document, and write it anyway", async () => {
    const { product, tools } = await aTodo();
    const there = await createDoc({ productId: product.id }, "Landing", "How a branch lands.");
    const made = JSON.parse(
      await run(tools, "create_doc", {
        title: "Sessions",
        description: "How sessions run.",
        content: `See [Landing](doc:${there.id}) and [the old one](doc:${GONE}).`,
      }),
    );
    expect(made.id).toBeTruthy();
    expect(made.linkWarning).toContain(`doc:${GONE}`);
    expect(made.linkWarning).not.toContain(there.id);

    const updated = JSON.parse(await run(tools, "update_doc", { doc_id: made.id, content: `See [Landing](doc:${there.id}).` }));
    expect(updated.linkWarning).toBeUndefined();

    const edited = JSON.parse(
      await run(tools, "edit_doc", { doc_id: made.id, old_string: "Landing", new_string: `Landing, and doc:${GONE}` }),
    );
    expect(edited.linkWarning).toContain(`doc:${GONE}`);
  });

  it("counts a link to a todo's attachment as sound", async () => {
    const { product, todo, tools } = await aTodo();
    const attached = await createDoc({ todoId: todo.id }, "Design", "drawn");
    const made = JSON.parse(
      await run(tools, "create_doc", { title: "Design notes", description: "d", content: `[it](doc:${attached.id})`, product_id: product.id }),
    );
    expect(made.linkWarning).toBeUndefined();
  });
});

describe("lint_docs", () => {
  it("reports broken links, over-size documents but no policy, missing descriptions and history narration", async () => {
    const { product, todo } = await aTodo();
    const sound = await createDoc({ productId: product.id }, "Sound", "Present tense.", "", null, { description: "What is sound." });
    await createDoc({ productId: product.id }, "Linked", `[a](doc:${sound.id}) [b](doc:${GONE})`, "", null, { description: "Links." });
    await createDoc({ productId: product.id }, "Long", "x".repeat(50_001), "", null, { description: "Long." });
    await createDoc({ productId: product.id }, "Verification standard", "y".repeat(60_000), "", null, { description: "The standard." });
    await createDoc(
      { productId: product.id },
      "History",
      "Since LNT-1 it reads. Before LNT-2's switch it wrote. Until LNT-3 lands, it waits. LNT-4 is a citation.",
      "architecture",
    );
    await createDoc({ productId: product.id }, "0001 A decision", "Since LNT-1 x. Since LNT-2 y. As of LNT-3 z.", "adr", null, { description: "A decision." });
    await createDoc({ todoId: todo.id }, "Not the tree", `[c](doc:${GONE})`);

    const report = JSON.parse(await run(docLintTools(product.id), "lint_docs", {}));
    expect(report.documents).toBe(6);
    expect(report.brokenLinks).toEqual([expect.objectContaining({ title: "Linked", missing: [GONE] })]);
    expect(report.overSize.map((d: { title: string }) => d.title)).toEqual(["Long"]);
    expect(report.noDescription.map((d: { title: string }) => d.title)).toEqual(["History"]);
    expect(report.narration).toEqual([
      expect.objectContaining({ title: "0001 A decision", phrases: 3, refs: 3, adr: true }),
      expect.objectContaining({ title: "History", phrases: 3, refs: 4, adr: false }),
    ]);
  });
});

describe("the lint's reading of text", () => {
  it("finds bare and markdown doc: links once each, case-blind", () => {
    const id = "AAAAAAAA-0000-4000-8000-000000000000";
    expect(docLinkIds(`[x](doc:${id}) and doc:${id.toLowerCase()}`)).toEqual([id.toLowerCase()]);
  });

  it("counts a dated phrase only where a ref follows it, by the product's prefixes", () => {
    expect(historyCounts("since AFK-1, Since then, before UTF-8, prior to  AFK-2", ["AFK"])).toEqual({ narration: 2, refs: 2 });
  });

  it("orders each list most to fix first", () => {
    const doc = (title: string, content: string) => ({ id: title, title, folder: "", description: "d", content });
    const report = lintDocs([doc("a", "since XY-1 since XY-2 since XY-3"), doc("b", "since XY-1 since XY-2 since XY-3 since XY-4")], new Set(), {
      splitAt: 10,
      prefixes: ["XY"],
    });
    expect(report.narration.map((d) => d.title)).toEqual(["b", "a"]);
    expect(report.overSize.map((d) => d.title)).toEqual(["b", "a"]);
  });
});
