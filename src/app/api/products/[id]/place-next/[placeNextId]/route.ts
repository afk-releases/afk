import { NextResponse } from "next/server";
import { getPlaceNext } from "@/lib/store/bound/place-next";
import { readRoute } from "@/lib/read-memo";
import { readOrders } from "@/lib/order-read";
import { placeNextHeld, placeNextRows } from "@/lib/place-next";
import { readRoadmapMilestones } from "@/lib/roadmap-milestones";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; placeNextId: string }> };

/**
 * What to place next's Inbox pane (AFK-1952): its record, each row as it
 * stands against the order now (ready, placed, or waiting on its proposal)
 * with the Plan milestone it names, and the roadmap's list of milestones
 * the Roadmap card shows (AFK-12526), read as that card reads it from the
 * same orders. The Inbox
 * row carries only what it draws; the pane reads the rest here when it
 * opens, with what Place in this order would leave out now, for the line
 * beside it. A past item's drawing of the roadmap is opened by its own link.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, placeNextId } = await params;
  const placeNext = await getPlaceNext(placeNextId);
  if (!placeNext || placeNext.productId !== id) return NextResponse.json({ error: "no such What to place next on this product" }, { status: 404 });
  // One read of the orders, for the rows and the list alike.
  const orders = await readOrders();
  const [rows, roadmap, held] = await Promise.all([
    placeNextRows(placeNext, orders.byProduct.get(id)),
    readRoadmapMilestones(id, async () => orders),
    placeNextHeld(placeNext, orders),
  ]);
  return NextResponse.json({ placeNext, rows, roadmap, held });
}, { memo: true });
