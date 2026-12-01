import { NextResponse } from "next/server";
import { openSitting } from "@/lib/sitting";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { refused } from "./refusals";

export const dynamic = "force-dynamic";

/**
 * Start the kick-off, and Rejoin (AFK-380, AFK-521, AFK-1955): a person's
 * press alone, which opens the open kick-off's deck and wakes nobody. The user is placed on the first unanswered slide of a deck not yet
 * started, or kept where they were; the product manager hears of the sitting
 * with their first input (`sitting.ts`). `id` is the live product manager,
 * whose transcript the stage shows, or null with none live — the stage
 * follows whichever one the first input wakes. Proof session's press on a
 * fixture board (AFK-9887) is noted as its own.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const notAPerson = notAPersonRefusal(req, "Starting the kick-off");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const result = await openSitting(id, pressedByFrom(req));
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ id: result.sessionId }, { status: 201 });
}
