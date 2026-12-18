import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { listProductNames } from "@/lib/store/bound/products";
import { relationshipsAmong } from "@/lib/store/bound/relationships";
import { runByOfClient } from "@/lib/store/bound/teams";
import { readRoute } from "@/lib/read-memo";
import { seesProduct } from "@/lib/sight";
import type { ClientLandscape, RelationshipView } from "@/lib/domain/relationships";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A client's landscape (AFK-2433, board 6 of AFK-2399's design): its
 * products, the team that runs each unmanaged one (AFK-14305), and the
 * accepted relationships among them, for *How its products
 * connect* on its Overview. Only accepted relationships are recorded, so a
 * pending Architecture change draws nothing until its Accept writes it.
 *
 * Remembered until `products`, `teams` or `product_relationships` is written, since
 * the Overview fetches it on every nudge. A person is sent only the products
 * they read, and a relationship only where they read both its ends, so a
 * client that keeps its products apart shows each person their own.
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    if (!(await getClient(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
    const products = (await listProductNames()).filter((p) => p.clientId === id);
    // The team that runs each unmanaged product, by name (AFK-14305).
    const runBy = await runByOfClient(id);
    const named = new Map(products.map((p) => [p.id, p]));
    const relationships: RelationshipView[] = [];
    for (const r of await relationshipsAmong([...named.keys()])) {
      const provider = named.get(r.providerId);
      const consumer = named.get(r.consumerId);
      // Both ends are this client's by construction; one that isn't is left out rather than named.
      if (!provider || !consumer) continue;
      relationships.push({
        ...r,
        provider: { id: provider.id, name: provider.name, slug: provider.slug },
        consumer: { id: consumer.id, name: consumer.name, slug: consumer.slug },
      });
    }
    const landscape: ClientLandscape = {
      products: products.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        archived: p.status === "archived",
        ...(p.managed === false ? { managed: false as const, ...(runBy.has(p.id) ? { team: runBy.get(p.id)! } : {}) } : {}),
      })),
      relationships,
    };
    return NextResponse.json(landscape);
  },
  {
    memo: true,
    sight: (body: ClientLandscape, sight) => ({
      products: body.products.filter((p) => seesProduct(sight, p.id)),
      relationships: body.relationships.filter((r) => seesProduct(sight, r.providerId) && seesProduct(sight, r.consumerId)),
    }),
  },
);
