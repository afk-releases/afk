import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, listProducts } from "@/lib/store/bound/products";
import { grantsOfClient } from "@/lib/store/bound/reach";

const { POST } = await import("./route");

/**
 * Giving a grant (AFK-993) names the reading product by its id alone
 * (AFK-3787): a giver hands it over from that product's Settings, since the
 * picker lists only what they see. A slug, which can be guessed, is refused
 * as a missing product is, so the grant confirms nothing it wasn't handed.
 */
async function aBoard() {
  const n = Math.random().toString(36).slice(2, 8);
  const own = await createClient(`Grant own ${n}`);
  const other = await createClient(`Grant other ${n}`);
  const doc = await createProduct(`Fixture app ${n}`, { clientId: own.id });
  const reader = await createProduct(`Fixture shop ${n}`, { clientId: other.id });
  const slug = (await listProducts()).find((p) => p.id === reader.id)!.slug;
  return { own, other, doc, reader, slug };
}

async function give(clientId: string, body: object) {
  const res = await POST(new Request(`http://x/api/clients/${clientId}/grants`, { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: clientId }),
  });
  return { status: res.status, body: await res.json() };
}

describe("POST /api/clients/[id]/grants", () => {
  it("refuses a reading product named by its slug, as it refuses a missing one, and writes no grant", async () => {
    const b = await aBoard();
    expect(b.slug).not.toBe(b.reader.id);
    const bySlug = await give(b.own.id, { readerProductId: b.slug, width: "product", productId: b.doc.id });
    expect(bySlug).toEqual({ status: 400, body: { error: "no such reading product" } });
    const missing = await give(b.own.id, { readerProductId: "no-such-product", width: "product", productId: b.doc.id });
    expect(missing).toEqual(bySlug);
    expect((await grantsOfClient(b.own.id)).given).toEqual([]);
  });

  it("gives a grant to a product named by its id, naming the reader product and its client", async () => {
    const b = await aBoard();
    const byId = await give(b.own.id, { readerProductId: b.reader.id, width: "product", productId: b.doc.id });
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ readerProductId: b.reader.id, readerProductName: b.reader.name, readerClientId: b.other.id, readerClientName: b.other.name });
    expect((await grantsOfClient(b.own.id)).given.map((g) => g.readerProductId)).toEqual([b.reader.id]);
  });
});
