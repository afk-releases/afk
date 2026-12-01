import { describe, expect, it, vi } from "vitest";
import { docLevel, roleDocsTools, todoDocsTools } from "./docs";
import type { ApprovePolicy } from "../session-channels";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type DocMeta } from "@/lib/domain/documents";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { HarnessTool, TextTool } from "../harness-tool";
import { DOC_DESCRIPTION_MAX } from "./catalogue";
import { z } from "zod";

/**
 * A document's one-line description (AFK-1970): what create_doc and
 * update_doc write, what list_docs and search_docs hand back, and the
 * listing a level at a time that keeps a whole tree inside one tool result.
 */

function run(tools: HarnessTool[], name: string, args: object): Promise<string> {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return Promise.resolve().then(() => (found as TextTool).run(args as never));
}

let n = 0;

async function aTodo() {
  const product = await createProduct(`Described ${++n}`);
  const todo = await createTodo(product.id, "Build the thing", BY_HUMAN);
  return { product, todo, tools: await todoDocsTools(product.id, todo.id) };
}

describe("create_doc and update_doc", () => {
  it("write a description as one line, and list_docs and search_docs hand it back", async () => {
    const { tools } = await aTodo();
    const made = JSON.parse(
      await run(tools, "create_doc", {
        title: "Landing",
        description: "How a branch lands:\n one queue per repo,  then a fast-forward.",
        content: "The lander rebases and checks.",
      }),
    );
    expect(made.descriptionWarning).toBeUndefined();
    expect((await getDoc(made.id))!.description).toBe("How a branch lands: one queue per repo, then a fast-forward.");

    const listed = JSON.parse(await run(tools, "list_docs", {}));
    expect(listed.product.documents).toEqual([
      { id: made.id, title: "Landing", description: "How a branch lands: one queue per repo, then a fast-forward." },
    ]);
    const hits = JSON.parse(await run(tools, "search_docs", { query: "lander" }));
    expect(hits[0]).toMatchObject({ id: made.id, description: "How a branch lands: one queue per repo, then a fast-forward." });

    await run(tools, "update_doc", { doc_id: made.id, description: "How a branch reaches main." });
    expect(await getDoc(made.id)).toMatchObject({ description: "How a branch reaches main.", content: "The lander rebases and checks." });
  });

  it("warn about a tree document written without one, and nothing else", async () => {
    const { tools, todo } = await aTodo();
    const bare = JSON.parse(await run(tools, "create_doc", { title: "Bare", content: "" }));
    expect(bare.descriptionWarning).toMatch(/no description/);
    const attached = JSON.parse(await run(tools, "create_doc", { title: "A design", content: "", todo_id: todo.ref }));
    expect(attached.descriptionWarning).toBeUndefined();
  });

  it("say what a description is for, and refuse one past its bound without serving the number", async () => {
    const { tools } = await aTodo();
    for (const name of ["create_doc", "update_doc"]) {
      const field = (tools.find((t) => t.name === name)!.schema as Record<string, z.ZodTypeAny>).description;
      expect(field.description).toMatch(/list_docs and search_docs show it beside the title/);
      expect(JSON.stringify(z.toJSONSchema(z.object({ description: field })))).not.toContain("maxLength");
      expect(field.safeParse("x".repeat(DOC_DESCRIPTION_MAX)).success).toBe(true);
      expect(field.safeParse("x".repeat(DOC_DESCRIPTION_MAX + 1)).success).toBe(false);
    }
  });

  it("describe a signed document with no card, leaving its acceptance and the trust task alone", async () => {
    const product = await createProduct(`Described policy ${++n}`);
    const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
    const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
    const tools = roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, approve);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "stg is disposable");
    const stamped = (await setDocAccepted(policy.id, true))!.acceptedAt;

    const written = JSON.parse(await run(tools, "update_doc", { doc_id: policy.id, description: "What sessions may do here." }));
    expect(approve).not.toHaveBeenCalled();
    expect(written.next).toBeUndefined();
    expect(await getDoc(policy.id)).toMatchObject({ description: "What sessions may do here.", content: "stg is disposable", acceptedAt: stamped });
  });
});

describe("list_docs a level at a time", () => {
  it("lists a level's documents and the folders under it, each counting everything beneath it", async () => {
    const { tools, product } = await aTodo();
    await createDoc({ productId: product.id }, "Overview", "");
    await createDoc({ productId: product.id }, "0001 A decision", "", "adr");
    await createDoc({ productId: product.id }, "Cells", "", "architecture");
    await createDoc({ productId: product.id }, "Lifecycle", "", "architecture/sessions/lifecycle");
    await createDoc({ productId: product.id }, "Runner", "", "architecture/sessions");

    const root = JSON.parse(await run(tools, "list_docs", {}));
    expect(root.product.documents.map((d: DocMeta) => d.title)).toEqual(["Overview"]);
    expect(root.product.folders).toEqual([
      { folder: "adr", documents: 1 },
      { folder: "architecture", documents: 3 },
    ]);

    const architecture = JSON.parse(await run(tools, "list_docs", { folder: "architecture" }));
    expect(architecture.folder).toBe("architecture");
    expect(architecture.product).toEqual({
      documents: [expect.objectContaining({ title: "Cells" })],
      folders: [{ folder: "architecture/sessions", documents: 2 }],
    });
    // A named owner lists one level too, flat rather than grouped.
    const named = JSON.parse(await run(tools, "list_docs", { product_id: product.id, folder: "architecture/sessions/" }));
    expect(named).toEqual({
      folder: "architecture/sessions",
      documents: [expect.objectContaining({ title: "Runner" })],
      folders: [{ folder: "architecture/sessions/lifecycle", documents: 1 }],
    });

    await expect(run(tools, "list_docs", { folder: "archtecture" })).rejects.toThrow(/no folder "archtecture"/);
  });

  /* afk's own tree was 261 documents on 3 Nov 2026, 97,153 characters as
     list_docs served it before. Its folders, as they stood, with titles and
     descriptions at about their real length: every level of the listing
     stays well inside 50,000 characters, the largest folder included. */
  it("keeps every level of a tree of afk's shape inside one result", () => {
    const shape: [string, number][] = [
      ["adr", 106], ["architecture", 44], ["architecture/sessions/lifecycle", 19], ["architecture/entities", 15],
      ["architecture/checkout", 12], ["architecture/design-system", 11], ["architecture/cells", 8],
      ["architecture/mac-service", 6], ["architecture/postgres-store", 6], ["adr/0072", 5],
      ["architecture/diagnosing-a-slow-afk", 5], ["adr/0022", 5], ["adr/0059", 4], ["architecture/sessions", 4],
      ["", 4], ["adr/0064", 4], ["security", 2], ["architecture/inbox", 1],
    ];
    const docs: DocMeta[] = [];
    // Twelve more, to 273, at the root and in architecture: room to grow.
    shape.push(["", 6], ["architecture", 6]);
    for (const [folder, count] of shape) {
      for (let i = 0; i < count; i++) {
        docs.push({
          id: crypto.randomUUID(),
          title: `0123 A decision about how one part of afk behaves, titled at length ${i}`.slice(0, 80),
          description: "What this document covers, written as one line a reader can choose by, at about the length one runs to in practice."
            .slice(0, 130),
          folder,
        } as DocMeta);
      }
    }
    expect(docs).toHaveLength(273);
    const folders = ["", ...new Set(docs.map((d) => d.folder))];
    const sizes = folders.map((f) => JSON.stringify(docLevel(docs, f), null, 2).length);
    expect(Math.max(...sizes)).toBeLessThan(50_000);
    // The whole tree at once, as before, would not have fitted.
    const whole = JSON.stringify(docs.map(({ id, title, description, folder }) => ({ id, title, description, folder })), null, 2);
    expect(whole.length).toBeGreaterThan(50_000);
  });
});
