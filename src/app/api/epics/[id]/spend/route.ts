import { NextResponse } from "next/server";
import { getEpic } from "@/lib/store/bound/epics";
import { spendFigure } from "@/lib/spend-figure";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * What an epic has cost (AFK-318), for the line under its pane's byline: its
 * member todos' figures summed — on whatever product each sits — and any
 * session at the epic's own altitude. `spend` is null where nothing is
 * recorded.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const epic = await getEpic(id);
  if (!epic) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ spend: await spendFigure({ epicId: epic.id }) });
});
