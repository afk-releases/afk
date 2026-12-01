import { NextResponse } from "next/server";
import { answerInSitting } from "@/lib/sitting";
import { SLIDE_ANSWERS } from "@/lib/domain/demo-deck";
import { personFrom } from "@/lib/sign-in";
import { pressedByFrom } from "@/lib/proof-session";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * One of the stage's outcome controls (AFK-379, AFK-521): written to the
 * store whether or not a product manager is live, then delivered to one —
 * the live one, or one woken to hear it. 409 where the slide has already
 * been answered, since a second surface pressing a card that has moved on
 * is answering nothing. A question slide is answered nowhere since
 * AFK-1905: its question is an Inbox card. Proof session's answer on a
 * fixture board (AFK-9887) is told as its own, never the user's.
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "Answering a slide on the stage");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const body = await req.json();
  if (typeof body.slide !== "string" || !body.slide) {
    return NextResponse.json({ error: "slide is required" }, { status: 400 });
  }
  if (!(SLIDE_ANSWERS as readonly string[]).includes(body.outcome)) {
    return NextResponse.json({ error: `outcome must be one of ${SLIDE_ANSWERS.join(", ")}` }, { status: 400 });
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  const result = await answerInSitting(id, body.slide, body.outcome, note, personFrom(req), pressedByFrom(req));
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, slide: result.slide });
}
