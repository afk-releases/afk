import { NextResponse } from "next/server";
import { designCard } from "@/lib/design-cards";

type Params = { params: Promise<{ id: string }> };

/**
 * A design as a `design:` card draws it (AFK-846): title, version, the board
 * the link names (`?board=`) or its first, and that board's still. `?v=`
 * pins a version; without it, the latest.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const q = new URL(req.url).searchParams;
  const v = Number(q.get("v"));
  const card = await designCard(id, Number.isInteger(v) && v > 0 ? v : undefined, q.get("board") ?? undefined);
  if (!card) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(card);
}
