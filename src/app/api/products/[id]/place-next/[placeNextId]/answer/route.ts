import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { placeInThisOrder, redirectPlaceNextAsPerson } from "@/lib/place-next";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

type Params = { params: Promise<{ id: string; placeNextId: string }> };

/**
 * Place in this order or Redirect on What to place next (AFK-1952): a
 * person's press alone. Placed places the ready rows in the listed order and
 * settles it; Redirect carries the person's words to the product manager,
 * which rewrites and redraws the Roadmap and prepares the list again. 409
 * where it was settled, or that version redirected, since. Proof session's
 * Redirect on a fixture board (AFK-9887) is told as its own.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Answering What to place next");
  if (refused) return refused;
  const { id, placeNextId } = await params;
  const body = (await req.json().catch(() => null)) as { outcome?: unknown; note?: unknown } | null;
  const outcome = body?.outcome;
  if (outcome !== "placed" && outcome !== "redirected") {
    return NextResponse.json({ error: "outcome must be one of placed, redirected" }, { status: 400 });
  }
  const by = await actorFrom(req);
  if (outcome === "placed") {
    const result = await placeInThisOrder(id, placeNextId, by);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, placeNext: result.placeNext, ...(result.refused ? { refused: result.refused } : {}) });
  }
  const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim() : null;
  if (!note) return NextResponse.json({ error: "say what should change" }, { status: 400 });
  const long = tooLongWords(note.length, NOTE_MAX);
  if (long) return NextResponse.json({ error: long }, { status: 400 });
  const result = await redirectPlaceNextAsPerson(id, placeNextId, note, by, pressedByFrom(req));
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, placeNext: result.placeNext });
}
