import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { spendFigure } from "@/lib/spend-figure";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * What a todo has cost (AFK-318), for the line under its pane's byline: its
 * sessions' turns and any eval run one of them started, in dollars and as a
 * share of the weekly limit. `spend` is null where nothing is recorded, and
 * the pane then says nothing.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ spend: await spendFigure({ todoId: todo.id }) });
});
