import { NextResponse } from "next/server";
import { liveSessions } from "@/lib/live-sessions";
import { personFrom } from "@/lib/sign-in";
import { PROOF_SESSION_ITEM_REFUSAL, isGateHeld, groupOfCard, recordPermission } from "@/lib/approvals";
import { actorFrom } from "@/lib/actor";
import { isProofSessionItem } from "@/lib/card-groups";
import { pressedByFrom } from "@/lib/proof-session";

type Params = { params: Promise<{ id: string }> };

/** Proof session answers a fixture repo's Pull requests item alone (AFK-11839), read from the card the session holds, never the request; its vote checks the rest. */
function proofSessionMay(pending: { toolName: string; input: Record<string, unknown> } | null): boolean {
  return !!pending && isProofSessionItem(pending.toolName, pending.input);
}

/** The words and answer vehicle a press carries: AskUserQuestion approvals carry {questions, answers}. */
function answerOf(body: { message?: unknown; updatedInput?: unknown }): { message?: string; updatedInput?: Record<string, unknown> } {
  const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined;
  const updatedInput = body.updatedInput && typeof body.updatedInput === "object" ? (body.updatedInput as Record<string, unknown>) : undefined;
  return { message, updatedInput };
}

/**
 * Resolve the card, or the answer an approval card's gate holds it back
 * with (AFK-1041): 403 saying who may, or 202 with the approvals so far,
 * the card still up.
 */
async function resolved(resolve: () => Promise<boolean>): Promise<boolean | NextResponse> {
  try {
    return await resolve();
  } catch (e) {
    if (!isGateHeld(e)) throw e;
    if (e.status === 403) return NextResponse.json({ error: e.message }, { status: 403 });
    return NextResponse.json({ ok: true, waiting: e.message, gate: e.state }, { status: 202 });
  }
}

export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const live = liveSessions.get(id);
  if (!live) return NextResponse.json({ error: "session not live" }, { status: 410 });
  const body = await req.json();
  const { message, updatedInput } = answerOf(body);
  const pending = live.pendingPermission?.requestId === body.requestId ? live.pendingPermission : null;
  const pressedBy = pressedByFrom(req);
  if (pressedBy && !proofSessionMay(pending)) return NextResponse.json({ error: PROOF_SESSION_ITEM_REFUSAL }, { status: 403 });
  const ok = await resolved(() => live.resolvePermission(body.requestId, body.allow === true, message, updatedInput, personFrom(req) ?? undefined, pressedBy ?? undefined));
  if (ok instanceof NextResponse) return ok;
  if (!ok) return NextResponse.json({ error: "no matching pending permission" }, { status: 409 });
  // A plain tool card's answer is recorded here; an approval card's vote was (AFK-1041).
  if (pending && !groupOfCard(pending.toolName, pending.input)) {
    await recordPermission(id, await actorFrom(req), pending.toolName, pending.input, body.allow === true);
  }
  return NextResponse.json({ ok: true });
}
