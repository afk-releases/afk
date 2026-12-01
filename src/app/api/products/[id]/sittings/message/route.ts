import { NextResponse } from "next/server";
import { messageInSitting } from "@/lib/sitting";
import { actorFrom } from "@/lib/actor";
import { sessionRevives } from "@/lib/session-revives";
import { pressedByFrom } from "@/lib/proof-session";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * The stage's own message box, shown while no product manager is live
 * (AFK-521): the words wake one, with the sitting's rules ahead of them.
 * `id` is the session they reached, for the stage to follow. Proof
 * session's words on a fixture board (AFK-9887) go as a peer's.
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "A message on the stage");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const body = await req.json();
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return NextResponse.json({ error: "text is required" }, { status: 400 });
  const result = await messageInSitting(id, text, await actorFrom(req), (sessionId, input) => sessionRevives.resume(sessionId, input), pressedByFrom(req));
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, id: result.sessionId });
}
