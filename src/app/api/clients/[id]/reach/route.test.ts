import { describe, expect, it } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import type { ClientReach } from "@/lib/domain/clients";
import type { Sight } from "@/lib/sight";

const { GET } = await import("./route");

/**
 * A client's reach (AFK-993): the grant picker's `readers` keep only the
 * products their reader sees (AFK-3787), so another client's names stay
 * private on a shared hub, and an Admin at All clients still sees every one.
 */
async function aBoard() {
  const n = Math.random().toString(36).slice(2, 8);
  const own = await createClient(`Reach own ${n}`);
  const other = await createClient(`Reach other ${n}`);
  const third = await createClient(`Reach third ${n}`);
  const app = await createProduct(`Fixture app ${n}`, { clientId: own.id });
  const site = await createProduct(`Fixture site ${n}`, { clientId: own.id });
  const shop = await createProduct(`Fixture shop ${n}`, { clientId: other.id });
  const till = await createProduct(`Fixture till ${n}`, { clientId: third.id });
  return { own, other, third, app, site, shop, till };
}

async function readersOf(clientId: string, sight?: Sight): Promise<string[]> {
  const headers: Record<string, string> = sight ? { [SIGHT_HEADER]: JSON.stringify(sight), [PERSON_HEADER]: "person:someone" } : {};
  const res = await GET(new Request(`http://x/api/clients/${clientId}/reach`, { headers }), { params: Promise.resolve({ id: clientId }) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as ClientReach;
  return body.readers.map((r) => r.id);
}

/** A client's Admin as `sightIn` builds them: the client's role, and each of its products listed. */
const adminOf = (...clients: { id: string; products: string[] }[]): Sight => ({
  all: null,
  clients: Object.fromEntries(clients.map((c) => [c.id, "admin"])),
  products: Object.fromEntries(clients.flatMap((c) => c.products.map((p) => [p, "admin"]))),
});

describe("GET /api/clients/[id]/reach", () => {
  it("sends a client's Admin no other client's product, where it keeps nothing apart", async () => {
    const b = await aBoard();
    const ids = await readersOf(b.own.id, adminOf({ id: b.own.id, products: [b.app.id, b.site.id] }));
    expect(ids).not.toContain(b.shop.id);
    expect(ids).not.toContain(b.till.id);
    expect(ids).toEqual([]);
  });

  it("sends a client's Admin only its own products, where it keeps them apart", async () => {
    const b = await aBoard();
    await updateClient(b.own.id, { productsApart: true });
    const ids = await readersOf(b.own.id, adminOf({ id: b.own.id, products: [b.app.id, b.site.id] }));
    expect(ids.sort()).toEqual([b.app.id, b.site.id].sort());
  });

  it("sends a person who also holds a role at a second client that client's products too", async () => {
    const b = await aBoard();
    const ids = await readersOf(b.own.id, adminOf({ id: b.own.id, products: [b.app.id, b.site.id] }, { id: b.other.id, products: [b.shop.id] }));
    expect(ids).toContain(b.shop.id);
    expect(ids).not.toContain(b.till.id);
  });

  it("sends an Admin at All clients every product outside the client, as a Mac's person reads it uncut", async () => {
    const b = await aBoard();
    const all = await readersOf(b.own.id, { all: "admin", clients: {}, products: {} });
    expect(all).toEqual(expect.arrayContaining([b.shop.id, b.till.id]));
    expect(all).not.toContain(b.app.id);
    expect(await readersOf(b.own.id)).toEqual(all);
  });
});
