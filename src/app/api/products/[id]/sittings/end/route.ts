import { NextResponse } from "next/server";
import { endSitting } from "@/lib/sitting";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * End on the stage with no product manager live (AFK-521): holds the deck.
 * With one live, the stage's End ends that session instead, which holds it
 * the same way (`endByHand`).
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "Ending the kick-off");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const result = await endSitting(id);
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, heldAt: result.deck.heldAt });
}
