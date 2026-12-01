import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { getClient } from "@/lib/store/bound/clients";
import { platformsViewSeen, productPlatformsView } from "@/lib/click-op-platforms-view";
import type { ClickOpPlatformsView } from "@/lib/domain/click-op-platforms";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The Click-op platforms card on a product's Settings (AFK-11817): its own
 * declarations, its client's, afk's own and the two switches. Read only: a
 * session proposes a platform and the Security lead judges it. A client's
 * declaration approved on another product names that product and the
 * session that proposed it only to a reader who sees it (AFK-12454).
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "no such product" }, { status: 404 });
  const client = await getClient(product.clientId);
  return NextResponse.json(await productPlatformsView(product, client?.name ?? "the client"));
}, { memo: true, sight: (body: ClickOpPlatformsView, sight) => platformsViewSeen(body, sight) });
