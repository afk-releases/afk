import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { giveGrant } from "@/lib/store/bound/reach";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PARKED_ACROSS_RULE } from "./preambles";
import { specFor } from "./session-specs";
import "./session-wire";

/*
 * AFK-14265: a Do, an exploration and a standing role hear that a parked Do
 * on another client's todo hears them only where the spawn finds the
 * product's reach crossing clients (`editsAcross`): afk's own product, read
 * through `AFK_HISTORY_PLATFORM`, or an editing grant on another client's.
 */
describe("the briefs on a parked Do across clients", () => {
  const was = process.env.AFK_HISTORY_PLATFORM;
  afterEach(() => {
    if (was === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = was;
  });

  async function briefings() {
    const tag = Math.random().toString(36).slice(2);
    const client = await createClient(`Parked across ${tag}`);
    const other = await createClient(`Parked across other ${tag}`);
    const product = await createProduct(`Parked across ${tag}`, { clientId: client.id });
    const theirs = await createProduct(`Parked across theirs ${tag}`, { clientId: other.id });
    await setProductRole(product.id, "ops_manager", true);
    const todo = await createTodo(product.id, "Record the journeys again", BY_HUMAN);
    const sessions = [
      await createSession("product", product.id, "Ops", "ops_manager"),
      await createSession("product", product.id, "An exploration"),
      await createSession("todo", todo.id, "Do", "do"),
    ];
    const texts = async () => await Promise.all(sessions.map(async (s) => (await specFor((await getSession(s.id))!)).systemPromptAppend));
    return { product, other, theirs, slug: (await getProduct(product.id))!.slug!, texts };
  }

  it("tells nobody on a product whose reach stays within its client, a grant that only reads included", async () => {
    const b = await briefings();
    await giveGrant({ readerProductId: b.product.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    for (const text of await b.texts()) expect(text).not.toContain(PARKED_ACROSS_RULE);
  });

  it("tells the Do, the exploration and the role on afk", async () => {
    const b = await briefings();
    process.env.AFK_HISTORY_PLATFORM = b.slug;
    for (const text of await b.texts()) expect(text).toContain(PARKED_ACROSS_RULE);
  });

  it("tells them where another client's grant edits its product", async () => {
    const b = await briefings();
    await giveGrant({ readerProductId: b.product.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, edit: true, givenBy: "Avery" });
    for (const text of await b.texts()) expect(text).toContain(PARKED_ACROSS_RULE);
  });
});
