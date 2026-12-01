import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { stopDriver } from "@/lib/click-op-driver";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Stop (AFK-10220): end a click op's driver at once. afk signs out of the
 * platform and ends it; nothing done before is undone. A person's press
 * alone, in the click op's group, whatever the Click ops switch says.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Stopping a click op");
  if (refused) return refused;
  const { id } = await params;
  const stopped = await stopDriver(id, await actorFrom(req));
  if (!stopped.ok) return NextResponse.json({ error: stopped.error }, { status: stopped.status });
  return NextResponse.json({ ok: true, run: stopped.run });
}
