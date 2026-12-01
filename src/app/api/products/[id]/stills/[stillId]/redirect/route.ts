import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { personFrom } from "@/lib/sign-in";
import { redirectStillAsPerson } from "@/lib/still-answer";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; stillId: string }> };

/**
 * Redirect a todo's still (AFK-1866): POST `{ words }`. The words go to the
 * product manager where it is on, and otherwise start an exploration seeded
 * with the still and the words. A person's press alone, since it records
 * their words.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Redirecting a still");
  if (refused) return refused;
  const { id, stillId } = await params;
  const body = await req.json().catch(() => ({}));
  const words = typeof body.words === "string" ? body.words : "";
  const result = await redirectStillAsPerson(id, stillId, { words }, { by: await actorFrom(req), as: personFrom(req) ?? "person" });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref, sentTo: result.sentTo, sessionId: result.sessionId ?? null });
}
