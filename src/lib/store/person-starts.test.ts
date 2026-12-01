import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";
import { BY_HUMAN } from "../domain/todos";

/**
 * The sessions a person started in a cell (AFK-4344), which its warm plan
 * orders the pools by: a cell start a person waited on that could claim a
 * warm pod, or an exploration whose first input a person typed.
 */
async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const cell = await store.addCell(`cell-${Math.random().toString(36).slice(2, 8)}`, "Cell");
  const acme = await store.createClient(`Acme ${Math.random()}`);
  await store.updateClient(acme.id, { cellId: cell.id });
  const shop = await store.createProduct(`Shop ${Math.random()}`, { clientId: acme.id });
  const other = await store.createClient(`Other ${Math.random()}`);
  const elsewhere = await store.createProduct(`Elsewhere ${Math.random()}`, { clientId: other.id });
  return { store, cell, acme, shop, elsewhere };
}

const person = { id: "p1", name: "Pat" };

describe("people's starts in a cell (AFK-4344)", () => {
  it("counts each session a person started once, by client and product, and nothing a person didn't", async () => {
    const { store, cell, acme, shop, elsewhere } = await board();
    const since = new Date(Date.now() - 60_000).toISOString();
    const typed = async (altitude: "product" | "client", attachId: string, mode?: string) => {
      const s = await store.createSession(altitude, attachId, "a session", mode as never);
      await store.appendSessionEvent(s.id, "user_input", { text: "hello", attachments: [], person });
      return s;
    };
    // Explorations a person typed into: one on the product, one on the client.
    const explored = await typed("product", shop.id);
    await typed("client", acme.id);
    // Its cell start, too: still one session.
    await store.appendSessionEvent(explored.id, "cell_start", { warm: true, pool: "warm-conversation", person: true, cell: "Cell" });
    // A wake's first input, and a role a person typed into: no exploration of a person's.
    const woken = await store.createSession("product", shop.id, "woken");
    await store.appendSessionEvent(woken.id, "user_input", { text: "wake", attachments: [], wake: true });
    await typed("product", shop.id, "ops_manager");
    // A role a person's message revived in the cell: counted by its cell start.
    const revived = await store.createSession("product", shop.id, "a role", "tech_lead" as never);
    await store.appendSessionEvent(revived.id, "cell_start", { warm: false, pool: "warm-conversation", person: true, cell: "Cell" });
    // A role's own wake, and a Do a person revived, which no warm pool serves.
    const wake = await store.createSession("product", shop.id, "a role", "ux_manager" as never);
    await store.appendSessionEvent(wake.id, "cell_start", { warm: false, pool: null, person: false, cell: "Cell" });
    const todo = await store.createTodo(shop.id, "a todo", BY_HUMAN);
    const doSession = await store.createSession("todo", todo.id, "a Do", "do");
    await store.appendSessionEvent(doSession.id, "cell_start", { warm: false, pool: null, person: true, cell: "Cell" });
    // Another client's, in no cell of this one.
    await typed("product", elsewhere.id);

    const starts = await store.personStartsInCell(cell.id, since);
    expect(starts.sort((a, b) => (a.productSlug ?? "").localeCompare(b.productSlug ?? ""))).toEqual([
      { clientId: acme.id, productSlug: null, starts: 1 },
      { clientId: acme.id, productSlug: shop.slug, starts: 2 },
    ]);
    // Nothing since a later time.
    expect(await store.personStartsInCell(cell.id, new Date(Date.now() + 60_000).toISOString())).toEqual([]);
  });
});
