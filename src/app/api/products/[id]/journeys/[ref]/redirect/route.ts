import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { redirectAsPerson } from "@/lib/journey-answer";
import { notAPersonRefusal } from "@/lib/person-only";
import { personFrom } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; ref: string }> };

/**
 * Redirect a journey at a step (AFK-1862): POST `{ recording, step, words }`.
 * The words go to the product manager where it is on, and otherwise start an
 * exploration seeded with the journey, the recording, the step and the words.
 * A person's press alone, since it records their words.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Redirecting a journey");
  if (refused) return refused;
  const { id, ref } = await params;
  const body = await req.json().catch(() => ({}));
  const recording = typeof body.recording === "string" ? body.recording : "";
  const step = typeof body.step === "number" ? body.step : Number.NaN;
  const words = typeof body.words === "string" ? body.words : "";
  if (!recording) return NextResponse.json({ error: "name the recording you watched" }, { status: 400 });
  const result = await redirectAsPerson(id, ref, { recording, step, words }, { by: await actorFrom(req), as: personFrom(req) ?? "person" });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref, sentTo: result.sentTo, sessionId: result.sessionId ?? null });
}
