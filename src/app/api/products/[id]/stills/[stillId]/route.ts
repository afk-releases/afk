import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { readStillPane } from "@/lib/stills-read";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; stillId: string }> };

/**
 * A todo's still (AFK-1866): its todo, its `Still:` line, its screenshot and
 * how a person answered it (`stills-read.ts`). 404 where the product has no
 * such still.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, stillId } = await params;
  const payload = await readStillPane(id, stillId);
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(payload);
}, { memo: true });
