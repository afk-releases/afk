import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { readJourneys } from "@/lib/journeys-read";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's Journeys page (AFK-1856): each journey's row, with where it
 * stands, what it runs on and the newest todo naming it (`journeys-read.ts`).
 * Remembered per URL until a table it read is written; what it runs on is
 * main's `.afk/journeys.yaml`, kept by the checkouts' heads.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const payload = await readJourneys(id);
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(payload);
}, { memo: true });
