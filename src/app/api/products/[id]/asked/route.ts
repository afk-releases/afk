import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { askedOfTeam, cutAsked } from "@/lib/asked-read";
import type { AskedOfTeam } from "@/lib/asked";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * An unmanaged product's Overview (AFK-2658): what afk has asked of its
 * team, longest waiting first, what waits on them, its Working agreement and
 * its connections. A managed product has none of it, so it answers 409.
 *
 * Cut to the reader: the work on another product that needs a linked todo,
 * and a filer named by its product, show only where they read that product;
 * the count of what waits stays whole.
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const { id } = await params;
    const product = await getProduct(id);
    if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
    if (product.managed !== false) return NextResponse.json({ error: `${product.name} is a product afk runs: its Overview is the dashboard` }, { status: 409 });
    return NextResponse.json(await askedOfTeam(id));
  },
  {
    memo: true,
    sight: (body: AskedOfTeam | { error: string }, sight) => ("asked" in body ? cutAsked(body, sight) : body),
  },
);
