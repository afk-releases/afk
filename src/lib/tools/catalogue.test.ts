import { describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { productTools } from "@/lib/harness-mcp";
import { clientDocsTools, docsTools } from "./surfaces";
import { addTodoTool, listProductsTool } from "./side-door";
import {
  askSchema,
  createProductTool,
  DOC_TITLE_MAX,
  TODO_BODY_MAX,
  todoBodySchema,
  TODO_TITLE_HINT,
  TODO_TITLE_MAX,
  TODO_TITLE_SAYS,
} from "./catalogue";
import { explorationSessionTools } from "./exploration";
import { askQuestionsSchema, askQuestionsTool } from "./questions";
import { verifyTools } from "./verify";
import type { HarnessTool, TextTool } from "../harness-tool";
import { z } from "zod";

/**
 * What a listing says about ref scope.
 *
 * AFK-22: a product's `todoPrefix` column is its override *or null*, and that
 * null reads as "no prefix" when it means "inherits its client's". A session
 * reading it concluded one client meant one scope and reasoned about a
 * rotation that was never going to touch the product it was working in. So
 * every listing carries the resolved prefix and, crucially, the rung that
 * chose it — the half that cannot be recovered from the string.
 */

// Every tool this file exercises returns prose; `read_asset`, the one
// that does not, has its own suite.
function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

async function rows(t: HarnessTool | TextTool): Promise<Record<string, unknown>[]> {
  return JSON.parse((await t.run({} as never)) as string);
}

function row(all: Record<string, unknown>[], id: string): Record<string, unknown> {
  const found = all.find((p) => p.id === id);
  if (!found) throw new Error(`product ${id} not listed`);
  return found;
}

let n = 0;

/** A client with a prefix, and two products: one inheriting, one overriding. */
async function aPortfolio() {
  const client = await createClient(`Acme${(n += 1)}`, "ACME");
  return {
    client,
    inherits: await createProduct(`Widget${n}`, { clientId: client.id }),
    overrides: await createProduct(`Gadget${n}`, { clientId: client.id, todoPrefix: "GAD" }),
  };
}

describe.each([
  ["the side door's list_products", () => listProductsTool()],
  ["the store-wide list_products", () => tool(docsTools, "list_products")],
])("%s", (_name, subject) => {
  it("resolves an inherited prefix and says it came from the client", async () => {
    const { inherits } = await aPortfolio();
    expect(row(await rows(subject()), inherits.id)).toMatchObject({
      effectiveTodoPrefix: "ACME",
      todoPrefixFrom: "client",
    });
  });

  it("resolves an override and says it came from the product", async () => {
    const { overrides } = await aPortfolio();
    expect(row(await rows(subject()), overrides.id)).toMatchObject({
      effectiveTodoPrefix: "GAD",
      todoPrefixFrom: "product",
    });
  });

  it("never reports a null prefix — the default is named, not absent", async () => {
    const product = await createProduct(`Orphan${(n += 1)}`);
    expect(row(await rows(subject()), product.id)).toMatchObject({
      effectiveTodoPrefix: "TODO",
      todoPrefixFrom: "default",
    });
  });

  /* The listing is what a session reads *before* rotating a client's prefix,
     so it has to survive the rotation truthfully: the inheriting product
     moves, the overriding one does not. */
  it("tracks a client rotation on the inheriting product only", async () => {
    const { client, inherits, overrides } = await aPortfolio();
    await updateClient(client.id, { todoPrefix: "LH" });
    const all = await rows(subject());
    expect(row(all, inherits.id)).toMatchObject({
      effectiveTodoPrefix: "LH",
      todoPrefixFrom: "client",
    });
    expect(row(all, overrides.id)).toMatchObject({
      effectiveTodoPrefix: "GAD",
      todoPrefixFrom: "product",
    });
  });
});

/**
 * What a listing says about who owns what.
 *
 * AFK-28: the side door's `list_products` is the only catalogue a scoped
 * session has, and it named neither the client a product belongs to nor
 * whether it had anything written about it. A session told to read a sibling
 * product's docs could not tell a sibling from a stranger, and could not tell
 * an empty tree from a full one. Both are now on the row, because both are
 * what turns the id into something worth calling `list_docs` with.
 */
describe("the side door's list_products", () => {
  it("names the client each product belongs to", async () => {
    const { client, inherits } = await aPortfolio();
    expect(row(await rows(listProductsTool()), inherits.id)).toMatchObject({
      clientId: client.id,
      clientName: client.name,
    });
  });

  it("counts the documents, so an empty tree is not opened to find out", async () => {
    const { inherits, overrides } = await aPortfolio();
    await createDoc({ productId: inherits.id }, "Overview", "");
    const all = await rows(listProductsTool());
    expect(row(all, inherits.id)).toMatchObject({ docCount: 1 });
    expect(row(all, overrides.id)).toMatchObject({ docCount: 0 });
  });
});

/**
 * Two tools sharing a name leaves one unreachable behind the dispatcher's
 * `find` while both are still advertised in `tools/list` — an agent sees the
 * same name twice with two different descriptions and cannot tell which it
 * gets. The client surface has always filtered its duplicate out; the
 * store-wide one had not.
 */
describe("the store-wide surface", () => {
  it("advertises each tool name exactly once", () => {
    const names = docsTools.map((t) => t.name);
    expect(names).toEqual([...new Set(names)]);
  });
});

/**
 * The guard a session finds out about only by being refused.
 *
 * AFK-33: across 24 sessions the raw zod `too_big` accounted for 58 refusals.
 * It names the maximum and not what was sent, so the only way to converge is
 * to cut blind and resubmit — one session took eight attempts. Both numbers,
 * and the difference between them, make the retry arithmetic.
 *
 * AFK-389: the number is stated nowhere else. A stated 4000 was written to,
 * norm or no norm, so neither the description nor the served JSON Schema
 * (`maxLength`, which is what `.max()` publishes) may carry it.
 */
describe("a todo body", () => {
  const schema = todoBodySchema("Optional markdown detail.");

  it("states no length to write to, in its prose or its served schema", () => {
    expect(schema.description).toBe("Optional markdown detail.");
    const served = JSON.stringify(z.toJSONSchema(z.object({ body: schema })));
    expect(served).not.toContain("maxLength");
    expect(served).not.toContain(String(TODO_BODY_MAX));
  });

  it("takes a long body without complaint — the guard is for a pasted document", () => {
    expect(schema.safeParse("x".repeat(8000)).success).toBe(true);
  });

  it("accepts a body exactly at the limit", () => {
    expect(schema.safeParse("x".repeat(TODO_BODY_MAX)).success).toBe(true);
  });

  it("says what was sent and how much to trim, not just the maximum", () => {
    const sent = TODO_BODY_MAX + 488;
    const result = schema.safeParse("x".repeat(sent));
    expect(result.success).toBe(false);
    const message = result.error!.issues[0].message;
    expect(message).toContain(String(sent));
    expect(message).toContain(String(TODO_BODY_MAX));
    expect(message).toContain("488");
  });

  it("stays optional, so a todo may be a title alone", () => {
    expect(schema.safeParse(undefined).success).toBe(true);
  });
});

/**
 * A product's goals (AFK-373): markdown, at any length — unlike a todo body
 * or the old one-paragraph ask, nothing here caps it.
 */
describe("a product's ask (Goals)", () => {
  it("takes markdown at any length, with no cap", () => {
    expect(askSchema.safeParse("x".repeat(50_000)).success).toBe(true);
  });
});

/**
 * The regression AFK-42 exists to prevent, and the reason the cap tests above
 * are not enough on their own.
 *
 * `update_product` on the product surface carried its own inline
 * `z.string().max(4000)` for the ask — a second copy of the limit *and* of the
 * description, which had already drifted. A test that only exercised
 * `askSchema` would have stayed green through the whole of it, because the
 * copy was never the thing under test. So assert the identity instead: every
 * surface that takes an ask must take *this* schema.
 */
describe("every surface that takes an ask", async () => {
  const unwrap = (field: unknown) => (field as z.ZodOptional<z.ZodString>).unwrap();

  const asks: Array<[string, unknown]> = [
    ["create_product", createProductTool("personal").schema.ask],
    ["the store-wide update_product", tool(docsTools, "update_product").schema.ask],
    [
      "a product session's update_product",
      tool(await productTools("any-product", "any-session"), "update_product").schema.ask,
    ],
  ];

  it.each(asks)("shares one definition with the others — %s", (_name, field) => {
    expect(unwrap(field)).toBe(askSchema);
  });
});

/**
 * AFK-373's *Decided*: goals are refused from a session's `update_product`
 * only on a product with a product manager on — there they are the user's,
 * set from the product screen, and the product manager proposes a change at
 * a sitting. Off a product with no product manager, a session may still set
 * them, as it always could.
 */
describe("update_product refuses goals on a product with a product manager", () => {
  it("refuses ask on the product-scoped surface when product_manager is on", async () => {
    const product = await createProduct(`A PM product ${Math.random()}`);
    await setProductRole(product.id, "product_manager", true);
    const update = tool(await productTools(product.id, "a-session"), "update_product");
    await expect(async () => update.run({ ask: "new goals" } as never)).rejects.toThrow("goals are the user's");
  });

  it("refuses ask on the store-wide surface when product_manager is on", async () => {
    const product = await createProduct(`A PM product ${Math.random()}`);
    await setProductRole(product.id, "product_manager", true);
    const update = tool(docsTools, "update_product");
    await expect(async () => update.run({ product_id: product.id, ask: "new goals" } as never)).rejects.toThrow(
      "goals are the user's",
    );
  });

  it("still lets a session set ask off a product with no product manager", async () => {
    const product = await createProduct(`A non-PM product ${Math.random()}`);
    const update = tool(await productTools(product.id, "a-session"), "update_product");
    const result = JSON.parse((await update.run({ ask: "new goals" } as never)) as string);
    expect(result.ask).toBe("new goals");
  });

  it("still lets a session set every other field on a product with a product manager", async () => {
    const product = await createProduct(`A PM product ${Math.random()}`);
    await setProductRole(product.id, "product_manager", true);
    const update = tool(await productTools(product.id, "a-session"), "update_product");
    const result = JSON.parse((await update.run({ icon: "🍸" } as never)) as string);
    expect(result.id).toBe(product.id);
  });
});

/**
 * AFK-916: an exploration on a product can move it into another client, as a
 * client's exploration can with assign_product and the front door can with
 * its own update_product. A Do and the standing roles cannot: the field is
 * not on their schema, and a call that sends it anyway is refused.
 */
describe("update_product moves a product into another client from its exploration", () => {
  const surfaceFor = async (job?: "ops_manager" | "product_manager") => {
    const product = await createProduct(`A moving product ${Math.random()}`);
    const session = await createSession("product", product.id, "a session", job);
    return { product, tools: await productTools(product.id, session.id) };
  };

  /* AFK-993: a move changes whose work the product's sessions reach, so a
     session may not make one into a client it is not in; the user does. */
  it("refuses a move into another client, which is the user's, and writes nothing", async () => {
    const { product, tools } = await surfaceFor();
    const before = (await getProduct(product.id))?.clientId;
    const into = await createClient(`Into ${Math.random()}`, "INTO");
    await expect(async () => tool(tools, "update_product").run({ client_id: into.id } as never)).rejects.toThrow(
      /outside what this session may change/,
    );
    expect((await getProduct(product.id))?.clientId).toBe(before);
  });

  /* AFK-3831: it names only the clients the session may be told of, its own among them. */
  it("serves list_clients beside it, naming its own client and no stranger", async () => {
    const { product, tools } = await surfaceFor();
    const stranger = await createClient(`Listed ${Math.random()}`);
    const clients = JSON.parse((await tool(tools, "list_clients").run({} as never)) as string);
    expect(clients.map((c: { id: string }) => c.id)).toContain(product.clientId);
    expect(clients.map((c: { id: string }) => c.id)).not.toContain(stranger.id);
  });

  it("refuses a client that does not exist, and writes nothing", async () => {
    const { product, tools } = await surfaceFor();
    const before = (await getProduct(product.id))?.clientId;
    await expect(async () => tool(tools, "update_product").run({ client_id: "no-such-client" } as never)).rejects.toThrow(
      "no client with id",
    );
    expect((await getProduct(product.id))?.clientId).toBe(before);
  });

  it.each([["a Do", "do"], ["the ops manager", "ops_manager"], ["the product manager", "product_manager"]] as const)(
    "is not offered to %s, and refused when sent",
    async (_, job) => {
      const product = await createProduct(`A staying product ${Math.random()}`);
      const tools =
        job === "do"
          ? await productTools(product.id, "a-do", "a-todo")
          : await productTools(product.id, (await createSession("product", product.id, "a role", job)).id);
      const update = tool(tools, "update_product");
      expect(Object.keys(update.schema)).not.toContain("client_id");
      expect(tools.map((t) => t.name)).not.toContain("list_clients");
      const into = await createClient(`Elsewhere ${Math.random()}`);
      await expect(async () => update.run({ client_id: into.id } as never)).rejects.toThrow("client_id is refused here");
      expect((await getProduct(product.id))?.clientId).not.toBe(into.id);
    },
  );
});

/**
 * AFK-917 had every move route name the old client's Spend sources lines;
 * AFK-925 took those sources out, and Spend is Claude's alone, so a move's
 * result says nothing about spend.
 */
describe("no move route reports spend lines left behind (AFK-925)", () => {
  const setUp = async () => {
    const from = await createClient(`Payer ${Math.random()}`);
    const into = await createClient(`Into ${Math.random()}`);
    const product = await createProduct(`Moved ${Math.random()}`, { clientId: from.id });
    return { into, product };
  };

  it("on the front door's update_product", async () => {
    const { into, product } = await setUp();
    const result = JSON.parse((await tool(docsTools, "update_product").run({ product_id: product.id, client_id: into.id } as never)) as string);
    expect(result.clientId).toBe(into.id);
    expect(result).not.toHaveProperty("spendLinesLeft");
  });

  // Since AFK-993 a session moves a product only within its own client.
  it("on a client exploration's assign_product, within its client", async () => {
    const { into } = await setUp();
    const own = await createProduct(`Own ${Math.random()}`, { clientId: into.id });
    const tools = clientDocsTools(into.id, (await createSession("client", into.id, "a client session")).id);
    const result = JSON.parse((await tool(tools, "assign_product").run({ product_id: own.id } as never)) as string);
    expect(result.clientId).toBe(into.id);
    expect(result).not.toHaveProperty("spendLinesLeft");
  });

  it("refuses a client exploration pulling in another client's product", async () => {
    const { into, product } = await setUp();
    const tools = clientDocsTools(into.id, (await createSession("client", into.id, "a client session")).id);
    await expect(async () => tool(tools, "assign_product").run({ product_id: product.id } as never)).rejects.toThrow(
      /outside what this session may change/,
    );
  });
});

/**
 * The hint AFK-133 added, asserted as an agent receives it rather than as zod
 * was told.
 *
 * The distinction is the whole point of the test. The first cut described the
 * inner string and let `update_todo` call `.optional()` on it — which returns a
 * fresh wrapper inheriting nothing, so that tool served an argument with no
 * prose while every type checked and every other test stayed green. Reading
 * `.description` off the field the surface actually publishes is the only thing
 * that catches it, and the next `.optional()` will hit it again.
 */
describe("every tool that takes a todo title", async () => {
  const titles: Array<[string, unknown]> = [
    ["add_todo on a session's own product", addTodoTool("a-product").schema.title],
    ["add_todo through the store-wide door", addTodoTool().schema.title],
    [
      "update_todo",
      tool(await productTools("any-product", "any-session", "any-todo"), "update_todo").schema
        .title,
    ],
    ["update_todo through the store-wide door", tool(docsTools, "update_todo").schema.title],
  ];

  it.each(titles)("says what the field is for — %s", (_name, field) => {
    expect((field as z.ZodTypeAny).description).toBe(TODO_TITLE_HINT);
  });

  /* AFK-11260: every todo is titled by the work, opening with its verb,
     wherever a todo's title is written. The draft's title is nested, so its
     words are in the tool's own description; a release Verify's finding
     embeds the hint. */
  it("titles every todo by the work, opening with its verb", () => {
    expect(TODO_TITLE_SAYS).toBe(
      'the work to be done, opening with its verb, and where something is wrong now, what is wrong, as in "Fix query_history failing on the hub"',
    );
    expect(TODO_TITLE_HINT).toContain(TODO_TITLE_SAYS);
  });

  it("holds a loose end's draft title to the same words", () => {
    expect(askQuestionsTool(async () => "").description).toContain(`headline of a row on Plan, ${TODO_TITLE_SAYS}`);
  });

  it("holds a release Verify finding's title to the same words", () => {
    const record = tool(verifyTools("any-session"), "record_verify");
    const served = JSON.stringify(z.toJSONSchema(z.object(record.schema as z.ZodRawShape)));
    expect(served).toContain(JSON.stringify(TODO_TITLE_SAYS).slice(1, -1));
  });
});

/**
 * Every title an agent writes, served with what it is for and no number
 * (AFK-1353). Agent-written todo titles doubled in a month under a served
 * `maxLength` of 200 — by imitating the titles they read rather than aiming at
 * the cap, but a stated number is still a target ("Writing for agents"), so the
 * bound is a refinement the served schema cannot express. The draft's title is
 * nested, so its served form is read out of the whole `ask_questions` schema.
 */
describe("every title an agent writes (AFK-1353)", async () => {
  const exploration = explorationSessionTools("any-session", undefined, "any-product", "explore");
  const fields: Array<[string, unknown, number]> = [
    ["add_todo on a session's own product", addTodoTool("a-product").schema.title, TODO_TITLE_MAX],
    ["add_todo through the store-wide door", addTodoTool().schema.title, TODO_TITLE_MAX],
    ["update_todo", tool(await productTools("any-product", "any-session", "any-todo"), "update_todo").schema.title, TODO_TITLE_MAX],
    ["update_todo through the store-wide door", tool(docsTools, "update_todo").schema.title, TODO_TITLE_MAX],
    ["create_epic", tool(exploration, "create_epic").schema.title, TODO_TITLE_MAX],
    ["update_epic", tool(exploration, "update_epic").schema.title, TODO_TITLE_MAX],
    ["set_title", tool(exploration, "set_title").schema.title, TODO_TITLE_MAX],
    ["create_doc", tool(docsTools, "create_doc").schema.title, DOC_TITLE_MAX],
    ["update_doc", tool(docsTools, "update_doc").schema.title, DOC_TITLE_MAX],
  ];

  it.each(fields)("says what it is for, and serves no maxLength — %s", (_name, field) => {
    expect((field as z.ZodTypeAny).description).toBeTruthy();
    expect(JSON.stringify(z.toJSONSchema(z.object({ title: field as z.ZodTypeAny })))).not.toContain("maxLength");
  });

  it.each(fields)("still refuses an accident past the guard — %s", (_name, field, max) => {
    expect((field as z.ZodTypeAny).safeParse("x".repeat(max)).success).toBe(true);
    expect((field as z.ZodTypeAny).safeParse("x".repeat(max + 1)).success).toBe(false);
  });

  it("serves a loose end's draft title with no maxLength", () => {
    const served = z.toJSONSchema(z.object(askQuestionsSchema)) as unknown as {
      properties: { questions: { items: { properties: { draft: { properties: { title: object } } } } } };
    };
    expect(JSON.stringify(served.properties.questions.items.properties.draft.properties.title)).not.toContain("maxLength");
    const draft = { question: "q", loose_end: true, options: [{ label: "a" }, { label: "b" }] };
    const parse = (title: string) =>
      z.object(askQuestionsSchema).safeParse({ questions: [{ ...draft, draft: { title } }] }).success;
    expect(parse("x".repeat(TODO_TITLE_MAX))).toBe(true);
    expect(parse("x".repeat(TODO_TITLE_MAX + 1))).toBe(false);
  });
});
