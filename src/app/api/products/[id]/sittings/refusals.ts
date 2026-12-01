import { NextResponse } from "next/server";
import type { SittingRefusal } from "@/lib/sitting";

/** What each refusal of a sitting's write says, and its status (AFK-521). */
const REFUSED: Record<SittingRefusal, { error: string; status: number }> = {
  "no-product": { error: "not found", status: 404 },
  "role-off": { error: "product manager is not switched on for this product", status: 409 },
  "no-deck": { error: "there is no kick-off open on this product — hold one from the product manager page", status: 409 },
  "no-slide": { error: "no such slide", status: 409 },
  "wrong-deck": { error: "that slide is not on this product's current deck", status: 409 },
  "already-answered": { error: "that slide has already been answered", status: 409 },
  "not-an-answer": {
    error: "an amendment slide is accepted, rejected or redirected, and a question slide is answered as its Question in the Inbox",
    status: 400,
  },
  "not-last": { error: "only the deck's last slide finishes it", status: 409 },
  "still-asks": { error: "that slide still asks something — answering it finishes the deck", status: 409 },
};

export function refused(reason: SittingRefusal) {
  const { error, status } = REFUSED[reason];
  return NextResponse.json({ error }, { status });
}
