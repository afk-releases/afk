import { NextResponse } from "next/server";
import { PROOF_SESSION_NAME, pressedByFrom } from "@/lib/proof-session";
import { getAmendment } from "@/lib/store/bound/amendments";
import { getDoc } from "@/lib/store/bound/docs";
import { getProduct, getTodo } from "@/lib/store/bound/products";
import { countLine, voteOnGate, voteRefusal } from "@/lib/approvals";
import { amendmentGate, applyAmendment, settlePendingAmendment, type AmendmentAnswer } from "@/lib/amendments";
import { actorFrom } from "@/lib/actor";
import { tellOwnerOfAmendments } from "@/lib/sitting";
import { settleWidenings } from "@/lib/guardrails/hold";
import { settleVerdictWidenings } from "@/lib/delivery/verdict-holds";
import { amendmentDetail } from "@/lib/inbox/amendments";
import { undoNoticeBy } from "@/lib/notices";
import { readRoute } from "@/lib/read-memo";
import { notAPersonRefusal } from "@/lib/person-only";
import { log } from "@/lib/log";
import { outsideRequest } from "@/lib/request-note";
import { applyAgreementRoles } from "@/lib/working-agreement-roles";
import { kickOffArchitect, runArchitectCheck } from "@/lib/architect";
import type { PolicyAmendment } from "@/lib/domain/policy-amendments";
import { writesAgreement } from "@/lib/domain/amendments";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; amendmentId: string }> };

const ANSWERS: readonly AmendmentAnswer[] = ["accepted", "rejected", "redirected"];

/**
 * One amendment as its Inbox pane draws it (AFK-2116): the edit word for
 * word, its writes beside the entries they change, and its trust todo's why,
 * read as the pane opens rather than sent with every item of the Inbox. An
 * Architecture change also carries its document whole as accepted and as
 * Accept would write it (AFK-2427), so the pane draws each view before and
 * after; that is read here, on the pane's path alone, and one still
 * waiting that no longer applies carries why in `stale` (AFK-10265). Only
 * someone who reads the product reaches it (the route manifest), and 404
 * where the amendment is another product's.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, amendmentId } = await params;
  const amendment = await getAmendment(amendmentId);
  if (!amendment || amendment.productId !== id) {
    return NextResponse.json({ error: "no such amendment on this product" }, { status: 404 });
  }
  const detail = await amendmentDetail(amendment);
  // A first draft's views are its own text (AFK-3547), which the pane draws from newString.
  if (amendment.document === "architect" && !amendment.creates) {
    const after = await applyAmendment(id, amendment, "architect");
    const before = "error" in after ? null : await getDoc(after.docId);
    if (before && !("error" in after)) detail.views = { before: before.content, after: after.content };
    // One still waiting that no longer applies says why, so the pane says so rather than draw a bare diff (AFK-10265).
    else if ("error" in after && amendment.outcome === null) detail.stale = after.error;
  }
  return NextResponse.json(detail);
}, { memo: true });

/**
 * An Ops policy or Security standard amendment answered in the Inbox (AFK-685, AFK-1004), or a notice
 * undone (`outcome: "undone"`, AFK-7227, below): Accept writes it
 * word for word, Decline… and Change it… record the user's line, exactly as
 * the stage's answer settles one (`settlePendingAmendment`). Settling takes
 * its slides still asking on an unheld deck off. Then the ops manager is
 * handed the answer (`tellOpsOfAmendments`), live or woken, to derive the
 * entries and close the trust todo, after the reply (AFK-4710). 409
 * where it is no longer pending.
 *
 * A person's press alone (AFK-3547): `notAPersonRefusal` refuses a
 * session, a driver and a machine before anything else is read. Only the
 * product's Policy approvers may answer it (AFK-1041, ADR 0079):
 * 403 for anyone else, naming who may, and with `people`, People's place in
 * Settings, where nobody else may (AFK-3935). An Accept that leaves it short of
 * its approvals needed is recorded and answered 202 with the count; one
 * Decline or Change it… settles it.
 */
export async function POST(req: Request, { params }: Params) {
  // What makes a signed document is a person's press alone (AFK-3547): never a session's, a driver's or a machine's.
  const refused = notAPersonRefusal(req, "Answering a signed document's amendment");
  if (refused) return refused;
  const { id, amendmentId } = await params;
  const body = (await req.json().catch(() => null)) as { outcome?: unknown; note?: unknown } | null;
  // A notice's Undo (AFK-7227): a person's alone, with their reason, which the Security lead hears.
  if (body?.outcome === "undone") {
    // Proof session answers an Amendment's Accept, Decline or Change it alone (AFK-9601), never a notice's Undo.
    if (pressedByFrom(req)) return NextResponse.json({ error: `${PROOF_SESSION_NAME} accepts, declines or changes an Amendment alone: a notice's Undo stays a person's` }, { status: 403 });
    return await undo(req, id, amendmentId, body.note);
  }
  const outcome = body?.outcome as AmendmentAnswer;
  if (!ANSWERS.includes(outcome)) {
    return NextResponse.json({ error: `outcome must be one of ${ANSWERS.join(", ")}` }, { status: 400 });
  }
  const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim() : null;
  if (outcome !== "accepted" && !note) {
    return NextResponse.json({ error: "say why, or what to change" }, { status: 400 });
  }
  const amendment = await getAmendment(amendmentId);
  if (!amendment || amendment.productId !== id) {
    return NextResponse.json({ error: "no such amendment on this product" }, { status: 404 });
  }
  if (amendment.outcome !== null) return NextResponse.json({ error: "that amendment is no longer waiting for an answer" }, { status: 409 });
  const actor = await actorFrom(req);
  const [product, trust] = await Promise.all([getProduct(id), getTodo(amendment.trustTodoId)]);
  const verdict = await voteOnGate(
    amendmentGate(amendment, product?.name ?? null, trust, product?.managed !== false),
    actor,
    outcome === "accepted" ? "approve" : "decline",
    { kind: "acceptance", note },
  );
  if (verdict.kind === "refused") return NextResponse.json({ error: verdict.reason, ...(verdict.people ? { people: verdict.people } : {}) }, { status: 403 });
  if (verdict.kind === "waiting") return NextResponse.json({ ok: true, waiting: countLine(verdict.state), gate: verdict.state }, { status: 202 });
  const settled = await settlePendingAmendment(amendmentId, outcome, note, actor);
  if (!settled) return NextResponse.json({ error: "that amendment is no longer waiting for an answer" }, { status: 409 });
  // An accepted Working agreement switches its roles (AFK-2654), and the architect switched on draws the product.
  if (settled.outcome === "accepted" && writesAgreement(product, settled.document)) {
    const on = await applyAgreementRoles(id);
    if (on.includes("architect")) {
      void kickOffArchitect(id, new Date()).catch((e) => log.error("amendments", `the architect's kick-off on ${id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  // Told and settled once the reply is on its way (AFK-4710): telling the
  // owner can wake its role's session, a wait on another session past the
  // door's cut, and the vote and the settled amendment are already written.
  // Outside the person's request, so its statements are the server's own.
  // An answer never told stays untold for the amendment retry sweep, and a
  // widening never settled for the guardrail sweep.
  outsideRequest(() => void tellAndSettle(id, settled));
  return NextResponse.json({ ok: true, amendment: settled });
}

/**
 * Undo a notice (AFK-7227): the old lines written back as a new version
 * naming the person, while the standard still holds the notice's lines as
 * it wrote them, and their reason handed to the Security lead. Only an Admin
 * of the product reaches it (the route manifest), and only a person's press
 * (`notAPersonRefusal`, above). One person who may vote on the notice's
 * Policy approvers gate undoes it alone (AFK-7550), recorded as that gate's
 * decline with their reason, as one approver's decline would have stopped
 * it; 403 for anyone else, naming who may. 400 without a reason, 404 where
 * it is no notice of this product, 409 where it was undone or its lines
 * have changed, recording nothing.
 */
async function undo(req: Request, productId: string, amendmentId: string, rawNote: unknown) {
  const note = typeof rawNote === "string" && rawNote.trim() ? rawNote.trim() : null;
  if (!note) return NextResponse.json({ error: "say why you undo it: the Security lead reads it" }, { status: 400 });
  const amendment = await getAmendment(amendmentId);
  if (!amendment?.notice || amendment.productId !== productId) return NextResponse.json({ error: "no such notice on this product" }, { status: 404 });
  const actor = await actorFrom(req);
  const [product, trust] = await Promise.all([getProduct(productId), getTodo(amendment.trustTodoId)]);
  const gate = amendmentGate(amendment, product?.name ?? null, trust, product?.managed !== false);
  const refusal = await voteRefusal(gate, actor);
  if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });
  const undone = await undoNoticeBy(amendmentId, actor, note);
  if ("error" in undone) return NextResponse.json({ error: undone.error }, { status: 409 });
  const decline = await voteOnGate(gate, actor, "decline", { kind: "acceptance", note });
  if (decline.kind !== "declined") log.warn("amendments", `the Undo of notice ${amendmentId} wasn't recorded as a decline on the gate: ${decline.kind === "refused" ? decline.reason : decline.kind}`);
  // Told once the reply is on its way, as an answer is (AFK-4710).
  outsideRequest(() => void tellOwnerOfAmendments(productId, undone.document).catch((e) => log.error("amendments", `the Undo of notice ${amendmentId} wasn't told to its owner: ${(e as Error).message}`)));
  return NextResponse.json({ ok: true, amendment: undone });
}

/**
 * Whose document it was hears the answer (AFK-1004, AFK-2051), then a held
 * change waiting on a Security standard widening is judged again, or
 * declined (AFK-2863). An accepted first draft of the Architecture is
 * checked at once (AFK-4501), so what it draws and nothing records reaches
 * the architect now rather than at the hourly sweep. Each failure is logged
 * and left to its sweep.
 */
async function tellAndSettle(productId: string, settled: Pick<PolicyAmendment, "document" | "trustTodoId" | "outcome" | "creates">): Promise<void> {
  await tellOwnerOfAmendments(productId, settled.document).catch((e) => log.error("amendments", `the answer on ${settled.trustTodoId} wasn't told to its owner: ${(e as Error).message}`));
  if (settled.document === "architect" && settled.creates && settled.outcome === "accepted") {
    await runArchitectCheck(productId, new Date(), { firstDraft: true }).catch((e) => log.error("amendments", `the architect's check after ${settled.trustTodoId}'s first draft failed: ${(e as Error).message}`));
  }
  if (settled.document === "security_lead") await settleWidenings(settled.trustTodoId).catch((e) => log.warn("guardrails", `widenings on ${settled.trustTodoId} weren't settled: ${(e as Error).message}`));
  // A delivery verdict widened under either document waits on it too (AFK-9443).
  if (settled.document === "security_lead" || settled.document === "ops_manager") await settleVerdictWidenings(settled.trustTodoId).catch((e) => log.warn("verdicts", `delivery verdicts on ${settled.trustTodoId} weren't settled: ${(e as Error).message}`));
}
