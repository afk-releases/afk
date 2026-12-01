import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { readJourneyPage } from "@/lib/journeys-read";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; ref: string }> };

/**
 * A journey's page (AFK-1856): its why, roles and test, what changed it and
 * the acceptances against it (`journeys-read.ts`). 404 where the product has
 * no journey by that ref. `?recording=<id>` plays a todo's recording of it
 * before the todo lands (AFK-5505), as its Inbox item names it.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id, ref } = await params;
  const recording = new URL(req.url).searchParams.get("recording") ?? undefined;
  const payload = await readJourneyPage(id, ref, { recording });
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(payload);
}, { memo: true });
