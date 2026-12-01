import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { retireAsPerson } from "@/lib/journey-retire";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; ref: string }> };

/**
 * Retire on a journey's page (AFK-1856): a person's press alone, the one way
 * a complete journey leaves the gates. Refused to a session's token, a driver
 * and a machine. 409 where it is already retired.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Retiring a journey");
  if (refused) return refused;
  const { id, ref } = await params;
  const result = await retireAsPerson(id, ref, await actorFrom(req));
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref });
}
