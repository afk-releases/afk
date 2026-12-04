import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { answerGate } from "@/lib/owners";
import { recordAnswer } from "@/lib/approvals";
import { liveSessions } from "@/lib/live-sessions";
import { answerText } from "@/lib/grill";

type Params = { params: Promise<{ id: string }> };

/**
 * The user reversing an answer the todo's origin gave this session (AFK-178):
 * which question, and what they pick in its place.
 *
 * Only a live session takes one. The override reaches the session as a
 * message on its input, and a dead session has no input to put it on — a
 * revival would write it as a `user_input`, the words of a human who did not
 * type them.
 *
 * Overriding is answering (AFK-1041): only who may answer the session's
 * questions may, its owner or anyone who steers while it is unowned, and
 * it is recorded as their answer.
 *
 * It answers the override as the transcript records it, so the row draws
 * it before the session's stream brings the event (AFK-11892).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const live = liveSessions.get(id);
  if (!live) return NextResponse.json({ error: "session not live" }, { status: 410 });
  const body = await req.json();
  const labels = Array.isArray(body.labels)
    ? body.labels.filter((l: unknown) => typeof l === "string")
    : [];
  if (typeof body.question !== "string" || labels.length === 0) {
    return NextResponse.json({ error: "question and labels are required" }, { status: 400 });
  }
  const otherText = typeof body.otherText === "string" ? body.otherText : undefined;
  const actor = await actorFrom(req);
  const gate = await answerGate(id, actor);
  if (gate.refusal) return NextResponse.json({ error: gate.refusal }, { status: 403 });
  if (!await live.overrideOriginAnswer(body.question, labels, otherText, actor)) {
    return NextResponse.json(
      { error: "no answer from an origin to override for that question" },
      { status: 409 },
    );
  }
  await recordAnswer(id, actor, gate.owner, body.question, [...labels, ...(otherText ? [otherText] : [])]);
  return NextResponse.json({ ok: true, answer: answerText(labels, otherText) });
}
