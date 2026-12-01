import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, getDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { explorationDocsTools, todoDocsTools } from "./docs";
import { clientDocsTools } from "./surfaces";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * Reads and writes both reach the whole store.
 *
 * AFK-28 widened the reads: a scoped surface could always read any document —
 * `read_doc` was never pinned outside the client surface — while being unable
 * to learn a single id it did not already own. A session told to read a
 * sibling product's docs therefore could not find them: it read a copy of
 * them out of a repo on disk, and then went round the tool surface into
 * sqlite for the ids.
 *
 * AFK-19 took the other half down. The write pin was meant to stop one
 * product's session rewriting another's canon, and what it actually produced
 * was a hand-written UPDATE on `~/.afk/afk.db` to relocate seventeen
 * documents the tool surface could not place. What these tests hold now is
 * that neither half refuses: every widening below is a call that used to
 * throw.
 */

// Every tool this file exercises returns prose; `read_asset`, the one
// that does not, has its own suite.
function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

/* Not async: a scope refusal throws synchronously, and wrapping it in a
   promise would turn every guard below into a silently passing test. */
function run(tools: HarnessTool[], name: string, args: object): Promise<string> | string {
  return tool(tools, name).run(args as never);
}

let n = 0;

/** Two products under one client, each with a document of its own. */
async function aPortfolio() {
  const client = await createClient(`Acme${(n += 1)}`);
  const mine = await createProduct(`Mine ${n}`, { clientId: client.id });
  const sibling = await createProduct(`Sibling ${n}`, { clientId: client.id });
  return {
    client,
    mine,
    sibling,
    myDoc: await createDoc({ productId: mine.id }, "My overview", `couchdb${n} here`),
    theirDoc: await createDoc({ productId: sibling.id }, "Their overview", `couchdb${n} there`),
    clientDoc: await createDoc({ clientId: client.id }, "Engagement", `couchdb${n} above`),
    // A session on a product is an exploration, and has been its surface
    // since AFK-156.
    tools: explorationDocsTools(
      { productId: mine.id },
      (await createSession("product", mine.id, "Read sideways")).id,
    ),
    term: `couchdb${n}`,
  };
}

describe("a product session reading sideways", () => {
  it("lists its own tree when it names no owner, beside its drafts, plans and records", async () => {
    const { tools } = await aPortfolio();
    const listed = JSON.parse(await run(tools, "list_docs", {}));
    expect(listed.product.documents.map((d: { title: string }) => d.title)).toEqual(["My overview"]);
    expect(listed).toMatchObject({ drafts: { documents: [] }, plans: { documents: [] }, records: { documents: [] } });
  });

  it("lists a sibling product's tree when it names one", async () => {
    const { tools, sibling } = await aPortfolio();
    const listed = JSON.parse(await run(tools, "list_docs", { product_id: sibling.id }));
    expect(listed.documents.map((d: { title: string }) => d.title)).toEqual(["Their overview"]);
  });

  it("lists the client's own tree, which is a different thing from its products'", async () => {
    const { tools, client } = await aPortfolio();
    const listed = JSON.parse(await run(tools, "list_docs", { client_id: client.id }));
    expect(listed.documents.map((d: { title: string }) => d.title)).toEqual(["Engagement"]);
  });

  it("searches a named product rather than its own", async () => {
    const { tools, sibling, term } = await aPortfolio();
    const hits = JSON.parse(await run(tools, "search_docs", { query: term, product_id: sibling.id }));
    expect(hits.map((h: { title: string }) => h.title)).toEqual(["Their overview"]);
  });

  /* The listing is what a session has when it does not yet know which product
     holds the answer — the case `list_products` cannot answer, because a doc
     count says a tree exists and not what is in it. */
  it("searches the whole store on everywhere, and every hit says whose it is", async () => {
    const { tools, term, mine, sibling } = await aPortfolio();
    const hits = JSON.parse(await run(tools, "search_docs", { query: term, everywhere: true }));
    const byTitle = Object.fromEntries(
      hits.map((h: { title: string; productName?: string; clientName?: string }) => [
        h.title,
        h.productName ?? h.clientName,
      ]),
    );
    expect(byTitle).toEqual({
      "My overview": mine.name,
      "Their overview": sibling.name,
      Engagement: expect.stringContaining("Acme"),
    });
  });

  it("reads a sibling's document by id", async () => {
    const { tools, theirDoc } = await aPortfolio();
    const doc = JSON.parse(await run(tools, "read_doc", { doc_id: theirDoc.id }));
    expect(doc.content).toContain("there");
  });

  /* Writes go as far as reads. This used to throw "at this session's
     altitude", and the refusal was what sent a session round the tools into
     sqlite. */
  it("rewrites a sibling's document", async () => {
    const { tools, theirDoc } = await aPortfolio();
    await run(tools, "update_doc", { doc_id: theirDoc.id, title: "Mine now" });
    expect((await getDoc(theirDoc.id))!.title).toBe("Mine now");
  });

  it("deletes a sibling's document", async () => {
    const { tools, theirDoc } = await aPortfolio();
    await run(tools, "delete_doc", { doc_id: theirDoc.id });
    expect(await getDoc(theirDoc.id)).toBeNull();
  });

  it("creates in a sibling's tree when it names one", async () => {
    const { tools, sibling } = await aPortfolio();
    const { id } = JSON.parse(
      await run(tools, "create_doc", {
        title: "Filed next door",
        content: "",
        product_id: sibling.id,
      }),
    );
    expect((await getDoc(id))!.productId).toBe(sibling.id);
  });

  /* A client product's case, from the altitude that hit it: a document assembled in
     one tree and belonging in another. */
  it("moves its own document into the client's tree", async () => {
    const { tools, myDoc, client } = await aPortfolio();
    await run(tools, "move_doc", { doc_id: myDoc.id, client_id: client.id });
    expect((await getDoc(myDoc.id))!.productId).toBeNull();
    expect((await getDoc(myDoc.id))!.clientId).toBe(client.id);
  });

  /* An unknown id used to be an empty listing, which reads as "that product
     has no documents" — the wrong conclusion, and one a session acts on. */
  it("says an unknown product id is unknown, and where the ids come from", async () => {
    const { tools } = await aPortfolio();
    await expect(async () => run(tools, "list_docs", { product_id: "not-a-product" })).rejects.toThrow(
      "call list_products",
    );
  });

  it("refuses everywhere and a named owner together", async () => {
    const { tools, sibling } = await aPortfolio();
    await expect(async () =>
      run(tools, "search_docs", { query: "x", everywhere: true, product_id: sibling.id }),
    ).rejects.toThrow("everywhere already searches the whole store");
  });
});

describe("a todo session reading sideways", () => {
  /* The todo surface's own listing is two altitudes in one object; a named
     product is one product's flat tree, and must not be folded into that
     shape. */
  it("keeps a named product's tree flat, apart from its own grouped listing", async () => {
    const { mine, sibling } = await aPortfolio();
    const todo = await createTodo(mine.id, "Build the thing", BY_HUMAN);
    const tools = await todoDocsTools(mine.id, todo.id);

    const own = JSON.parse(await run(tools, "list_docs", {}));
    const theirs = JSON.parse(await run(tools, "list_docs", { product_id: sibling.id }));

    expect(Object.keys(own)).toEqual(["todo", "product"]);
    expect(theirs.documents.map((d: { title: string }) => d.title)).toEqual(["Their overview"]);
  });
});

describe("a client session writing down", () => {
  /* Its preamble had been promising the read all along — "other owners'
     documents are visible read-only" — while `list_products` handed out ids
     that `read_doc` then refused. */
  it("reads its own product's document", async () => {
    const { client, myDoc } = await aPortfolio();
    const doc = JSON.parse(await run(clientDocsTools(client.id), "read_doc", { doc_id: myDoc.id }));
    expect(doc.title).toBe("My overview");
  });

  it("rewrites its own product's document", async () => {
    const { client, myDoc } = await aPortfolio();
    await run(clientDocsTools(client.id), "update_doc", { doc_id: myDoc.id, title: "Mine now" });
    expect((await getDoc(myDoc.id))!.title).toBe("Mine now");
  });

  /* AFK-19 as it was actually hit: seventeen documents built at the client
     altitude, sixteen of which belonged to a product. This is the whole of
     that workaround, now. */
  it("creates straight into a product it owns", async () => {
    const { client, mine } = await aPortfolio();
    const { id } = JSON.parse(
      await run(clientDocsTools(client.id), "create_doc", {
        title: "Platform architecture",
        content: "",
        product_id: mine.id,
      }),
    );
    expect((await getDoc(id))!.productId).toBe(mine.id);
    expect((await getDoc(id))!.clientId).toBeNull();
  });

  it("defaults to the client's own tree when it names no owner", async () => {
    const { client } = await aPortfolio();
    const { id } = JSON.parse(
      await run(clientDocsTools(client.id), "create_doc", { title: "Engagement notes", content: "" }),
    );
    expect((await getDoc(id))!.clientId).toBe(client.id);
  });

  it("moves a document it built down into the product it describes", async () => {
    const { client, mine, clientDoc } = await aPortfolio();
    await run(clientDocsTools(client.id), "move_doc", {
      doc_id: clientDoc.id,
      product_id: mine.id,
      folder: "architecture",
    });
    expect((await getDoc(clientDoc.id))!.clientId).toBeNull();
    expect((await getDoc(clientDoc.id))!.productId).toBe(mine.id);
    expect((await getDoc(clientDoc.id))!.folder).toBe("architecture");
  });
});
