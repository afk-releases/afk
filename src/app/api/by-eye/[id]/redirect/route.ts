import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { pressRedirect } from "@/lib/by-eye";
import { pressed, refuseMachine } from "@/lib/by-eye-http";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Redirect on a by-eye check (AFK-1953): POST `{ words }`, what the person
 * found. The UX manager files it, or adds it to the todo that owns the
 * surface.
 */
export async function POST(req: Request, { params }: Params) {
  const no = refuseMachine(req);
  if (no) return no;
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const words = typeof body.words === "string" ? body.words : "";
  if (!words.trim()) return NextResponse.json({ error: "say what you found: the UX manager files it" }, { status: 400 });
  const long = tooLongWords(words.length, NOTE_MAX);
  if (long) return NextResponse.json({ error: long }, { status: 400 });
  return pressed(await pressRedirect(id, words, await actorFrom(req)));
}
