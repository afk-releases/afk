import { NextResponse } from "next/server";
import { finishSitting } from "@/lib/sitting";
import { pressedByFrom } from "@/lib/proof-session";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * The stage's Finish (AFK-541), on a last slide that asks nothing: records
 * an open note noted and tells the product manager the user has reached the
 * end, once, or Proof session where its steps pressed it on a fixture board
 * (AFK-9887).
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "Finishing the kick-off");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const body = await req.json();
  if (typeof body.slide !== "string" || !body.slide) {
    return NextResponse.json({ error: "slide is required" }, { status: 400 });
  }
  const result = await finishSitting(id, body.slide, pressedByFrom(req));
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, endReachedAt: result.deck.endReachedAt });
}
