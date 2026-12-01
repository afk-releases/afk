import { NextResponse } from "next/server";
import { designManifestsOf } from "@/lib/store/bound/designs";
import { getPlaceNext } from "@/lib/store/bound/place-next";
import { readRoute } from "@/lib/read-memo";
import { readOrders } from "@/lib/order-read";
import { placeNextRows } from "@/lib/place-next";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; placeNextId: string }> };

/**
 * What to place next's Inbox pane (AFK-1952): its record, each row as it
 * stands against the order now (ready, placed, or waiting on its proposal),
 * and the boards of the Roadmap as drawn. The Inbox row carries only what it
 * draws; the pane reads the rest here when it opens.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, placeNextId } = await params;
  const placeNext = await getPlaceNext(placeNextId);
  if (!placeNext || placeNext.productId !== id) return NextResponse.json({ error: "no such What to place next on this product" }, { status: 404 });
  const order = (await readOrders()).byProduct.get(id);
  const rows = await placeNextRows(placeNext, order);
  const manifest =
    placeNext.designId && placeNext.designVersion ? (await designManifestsOf(placeNext.designId, [placeNext.designVersion])).get(placeNext.designVersion) : undefined;
  const boards = (manifest?.boards ?? []).map((b) => ({ file: b.file, title: b.title, frame: b.frame }));
  return NextResponse.json({ placeNext, rows, boards });
}, { memo: true });
