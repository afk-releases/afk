import { NextResponse } from "next/server";
import { clientReach } from "@/lib/client-reach";
import type { ClientReach } from "@/lib/domain/clients";
import { readRoute } from "@/lib/read-memo";
import { seesProduct, type Sight } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A client's reach (AFK-993), for its Settings: whether it keeps its products
 * apart, the grants it gave and its products read by, and afk's reads of its
 * work, a page at a time (`before`, the oldest line's time).
 *
 * The grant picker's `readers` keep only the products the reader sees
 * (AFK-3787): another client's names stay private, and its Admin hands over
 * a product's id instead, which the grant dialog takes.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const before = new URL(req.url).searchParams.get("before") ?? undefined;
  const reach = await clientReach(id, before);
  if (!reach) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(reach);
}, { sight: (body: ClientReach, sight: Sight) => ({ ...body, readers: body.readers.filter((r) => seesProduct(sight, r.id)) }) });
