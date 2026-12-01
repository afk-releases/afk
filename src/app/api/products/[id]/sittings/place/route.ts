import { NextResponse } from "next/server";
import { moveInSitting } from "@/lib/sitting";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * The stage's arrows and slide strip (AFK-521): the user's place in the
 * deck. Moving past a note records it noted. Arriving at the last slide is
 * not the end: Finish is (`../finish`, AFK-541).
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "Moving through the kick-off's slides");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const body = await req.json();
  if (typeof body.slide !== "string" || !body.slide) {
    return NextResponse.json({ error: "slide is required" }, { status: 400 });
  }
  const result = await moveInSitting(id, body.slide);
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, currentSlideId: result.deck.currentSlideId });
}
