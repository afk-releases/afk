import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { startDriver } from "@/lib/click-op-driver";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * *Open the sign-in* and *Try again* (AFK-10220): a fresh driver for an
 * approved click op, on its standing approval, with a fresh browser and a
 * fresh sign-in. A person's press alone, in the click op's group; refused
 * while Click ops are off or a driver is already on it.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Starting a click op's browser");
  if (refused) return refused;
  const { id } = await params;
  const started = await startDriver(id, await actorFrom(req));
  if (!started.ok) return NextResponse.json({ error: started.error }, { status: started.status });
  return NextResponse.json({ ok: true, run: started.run });
}
