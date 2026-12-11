import { NextResponse } from "next/server";
import { liveSessions } from "@/lib/live-sessions";
import { personFrom } from "@/lib/sign-in";
import { actorFrom } from "@/lib/actor";
import { answerGate, takeUnowned } from "@/lib/owners";
import { recordAnswer } from "@/lib/approvals";
import { PROOF_SESSION_NAME, pressedByFrom } from "@/lib/proof-session";

type Params = { params: Promise<{ id: string }> };

/**
 * One answer to the question on screen — or a decline, when the human would
 * rather reply in their own words.
 *
 * Separate from the permission route because the session, not the browser,
 * owns the queue now (AFK-111): what arrives here is a press, and what it
 * means — which question it answers, whether it took the recommendation, what
 * it does to the tail — is worked out against the batch the session holds.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const live = liveSessions.get(id);
  if (!live) return NextResponse.json({ error: "session not live" }, { status: 410 });
  const body = await req.json();
  if (body.decline === true) {
    if (!await live.declineQuestions()) {
      return NextResponse.json({ error: "no questions on offer" }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  }
  const labels = Array.isArray(body.labels) ? body.labels.filter((l: unknown) => typeof l === "string") : [];
  if (typeof body.question !== "string" || labels.length === 0) {
    return NextResponse.json({ error: "question and labels are required" }, { status: 400 });
  }
  const otherText = typeof body.otherText === "string" ? body.otherText : undefined;
  // Proof session answers a Question alone (AFK-9601), never an act handed to a person.
  const pressedBy = pressedByFrom(req);
  const onOffer = live.grillState?.current;
  if (pressedBy && onOffer && onOffer.question === body.question && onOffer.hand) {
    return NextResponse.json({ error: `${PROOF_SESSION_NAME} answers a Question alone: an act handed to a person stays a person's` }, { status: 403 });
  }
  // Its work's owner answers, or anyone who steers while it is unowned,
  // whose answer takes it; anyone else is refused, told who may (AFK-1040).
  // So does the person the question names, or, where it names nobody,
  // anyone in the turn, neither of whom it makes the owner (AFK-13842).
  const actor = await actorFrom(req);
  const gate = await answerGate(id, actor, live.askedOf(actor));
  if (gate.refusal) return NextResponse.json({ error: gate.refusal }, { status: 403 });
  // A press against a card that has already moved on — another surface got
  // there first. Not an error the human should see: their answer simply lost.
  if (!await live.answerQuestion(body.question, labels, otherText, personFrom(req) ?? undefined, pressedBy ?? undefined)) {
    return NextResponse.json({ error: "that question is no longer on offer" }, { status: 409 });
  }
  if (!gate.owner) await takeUnowned(id, actor);
  await recordAnswer(id, actor, gate.owner, body.question, [...labels, ...(otherText ? [otherText] : [])]);
  return NextResponse.json({ ok: true });
}
