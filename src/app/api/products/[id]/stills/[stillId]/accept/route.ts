import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { personFrom } from "@/lib/sign-in";
import { acceptStillAsPerson } from "@/lib/still-answer";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; stillId: string }> };

/**
 * Accept a todo's still (AFK-1866): recorded with the commit it was taken at
 * as the version the person saw. A person's press alone: refused to a
 * session's token, a driver and a machine. 409 where it isn't taken yet, or
 * is already answered.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Accepting a still");
  if (refused) return refused;
  const { id, stillId } = await params;
  const result = await acceptStillAsPerson(id, stillId, { by: await actorFrom(req), as: personFrom(req) ?? "person" });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref });
}
