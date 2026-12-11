import { NextResponse } from "next/server";
import { PROOF_SESSION_NAME, pressedByFrom } from "@/lib/proof-session";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { answerDelivery } from "@/lib/answer-delivery";
import { personFrom } from "@/lib/sign-in";
import { actorFrom } from "@/lib/actor";
import { getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { answerGate, takeUnowned } from "@/lib/owners";
import { PROOF_SESSION_ITEM_REFUSAL, isGateHeld, groupOfCard, recordAnswer } from "@/lib/approvals";
import { isProofSessionItem } from "@/lib/card-groups";
import { log } from "@/lib/log";
import type { DeferredQuestion } from "@/lib/domain/cards";

type Params = { params: Promise<{ id: string }> };

/**
 * Why Proof session may not answer this stored item, or null where it may:
 * a Question (AFK-9601), and of the rest a fixture repo's Pull requests item
 * alone (AFK-11839), read from the stored item, never another Delivery, an
 * approval, a Loose end, a Command or an act handed to a person. Its vote
 * checks the item's product and repo.
 */
function proofSessionRefusal(card: DeferredQuestion): string | null {
  if (card.command || card.hand) return `${PROOF_SESSION_NAME} answers a Question alone: a Delivery, an approval, a Loose end, a Command and an act handed to a person stay a person's`;
  if (card.card && !isProofSessionItem(card.card.tool, card.card.proposal)) return PROOF_SESSION_ITEM_REFUSAL;
  return null;
}

/**
 * Answer a stored card (AFK-588) with its own options and Other — the body
 * today's card sends, `{ labels, otherText }`. Recorded on its question, then
 * handed to the session that asked by the delivery the sitting's answers
 * take: a Do's on its todo, anyone else's on its session. The reply goes
 * once it is recorded, before that delivery ends (AFK-4709). 409 where it is no
 * longer open, or the pick is not one of its options.
 *
 * `here: true` says it was answered on the asking session's own page, not
 * in the Inbox (AFK-886): the user's act in that session, so the turn the
 * answer starts is theirs where it is delivered now. The panel says which
 * mount it is; nothing is read from the referer.
 *
 * Only its work's owner may answer it, or anyone who steers while it is
 * unowned, whose answer makes them its owner (ADR 0005 as AFK-1040 amends
 * it), or the person it names, whose answer takes nothing (AFK-13842): 403
 * for anyone else, naming who may. An approval card is its
 * approver group's alone (AFK-1041, ADR 0079): 403 for anyone outside it,
 * and an Accept that leaves it short of its approvals needed is recorded and
 * answered 202 with the count, the card still open.
 *
 * A stored command's card (AFK-890) sends its Done or Didn't as the label
 * and what was typed beside it as `note`, which is its answer's words
 * without an Other.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { labels?: unknown; otherText?: unknown; note?: unknown; here?: unknown } | null;
  const labels = Array.isArray(body?.labels) ? body.labels.filter((l): l is string => typeof l === "string") : [];
  const typed = typeof body?.otherText === "string" && body.otherText.trim() ? body.otherText.trim() : null;
  const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim() : null;
  // Its work's owner answers, or, while it is unowned, anyone who steers,
  // whose answer takes it (AFK-1040). An approval card is its group's.
  const card = await getDeferredQuestion(id);
  const refused = card && pressedByFrom(req) ? proofSessionRefusal(card) : null;
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  const actor = await actorFrom(req);
  const approval = !!card?.card && groupOfCard(card.card.tool, card.card.proposal) !== null;
  // The person it names answers it too, without taking the work (AFK-13842).
  const gate = card && !approval ? await answerGate(card.sessionId, actor, { to: card.toPerson, live: false, inTurn: false }) : null;
  if (gate?.refusal) return NextResponse.json({ error: gate.refusal }, { status: 403 });
  let answered;
  try {
    answered = await answerStoredCard(
      id,
      labels.filter((l) => l !== "Other"),
      labels.includes("Other") ? typed : note,
      personFrom(req),
      pressedByFrom(req),
    );
  } catch (e) {
    if (!isGateHeld(e)) throw e;
    if (e.status === 403) return NextResponse.json({ error: e.message }, { status: 403 });
    return NextResponse.json({ ok: true, waiting: e.message, gate: e.state }, { status: 202 });
  }
  if (!answered) return NextResponse.json({ error: "that question is no longer waiting for an answer" }, { status: 409 });
  if (gate && !gate.owner) await takeUnowned(answered.sessionId, actor);
  if (gate) await recordAnswer(answered.sessionId, actor, gate.owner, answered.question, [...answered.labels ?? [], ...(answered.typed ? [answered.typed] : [])]);
  // Delivered once the reply is on its way (AFK-4709): reaching the asker
  // can wait on a session that is ending, or on a runner a restart spared,
  // past the door's cut, and the answer is already recorded. One that never
  // reaches it stays untold in the store for its next start, revive or the
  // origin answers sweep (AFK-3613).
  const here = body?.here === true;
  void answerDelivery.deliverAnswersOf(answered, here).catch((e) => log.error("questions/answer", `could not deliver the answer to card ${id}`, e));
  return NextResponse.json({ ok: true });
}
