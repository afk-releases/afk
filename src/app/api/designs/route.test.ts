import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { publishDesign } from "@/lib/store/bound/designs";
import { createProduct } from "@/lib/store/bound/products";
import type { DesignOwner } from "@/lib/designs";
import { GET } from "./route";

async function list(query: string) {
  const res = await GET(new Request(`http://x/api/designs?${query}`));
  return { status: res.status, body: await res.json() };
}

async function publish(owner: DesignOwner, title: string) {
  const { design } = await publishDesign({
    owner,
    manifest: { title, boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
    files: [],
    note: "x",
    sessionId: null,
  });
  return design;
}

const tag = () => Math.random().toString(36).slice(2);

/** A product's and a client's own designs, as their Docs pages list them (AFK-927). */
describe("GET /api/designs", () => {
  it("lists the designs a product owns, and not its neighbour's", async () => {
    const product = await createProduct(`Designs ${tag()}`);
    const other = await createProduct(`Designs ${tag()}`);
    const mine = await publish({ productId: product.id }, "Fixture design");
    await publish({ productId: other.id }, "Not this one");
    const { body } = await list(`product=${product.id}`);
    expect(body.designs.map((d: { id: string; title: string; href: string }) => [d.id, d.title, d.href])).toEqual([
      [mine.id, "Fixture design", `/designs/${mine.id}`],
    ]);
  });

  it("lists the designs a client owns", async () => {
    const client = await createClient(`Client ${tag()}`);
    const mine = await publish({ clientId: client.id }, "Client design");
    const { body } = await list(`client=${client.id}`);
    expect(body.designs.map((d: { id: string }) => d.id)).toEqual([mine.id]);
  });

  it("asks for an owner where none is named", async () => {
    expect((await list("")).status).toBe(400);
  });
});
