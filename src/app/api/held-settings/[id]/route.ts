import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { countLine } from "@/lib/approvals";
import { answerHeld, withdrawHeld } from "@/lib/held-settings";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A Guardrail approver's answer to a held setting (AFK-1041, ADR 0079):
 * `{ approve: true }`, or `{ approve: false, note }` to decline it. 403 for
 * the asker and anyone outside the group, naming who may; 202 with the
 * count while it waits for more; 409 once it's settled. The group is the
 * gate, not a role at the setting's scope: a Guardrail approver at All
 * clients who is a Member of one client still answers one at All clients.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { approve?: unknown; note?: unknown };
  if (typeof body.approve !== "boolean") return NextResponse.json({ error: "say approve: true or false" }, { status: 400 });
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  const answer = await answerHeld(id, await actorFrom(req), body.approve, note);
  if (answer.kind === "refused") return NextResponse.json({ error: answer.error }, { status: answer.status });
  if (answer.kind === "waiting") return NextResponse.json({ ok: true, waiting: countLine(answer.state), gate: answer.state }, { status: 202 });
  return NextResponse.json({ ok: true, held: answer.held });
}

/** Its asker takes it back. */
export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const answer = await withdrawHeld(id, await actorFrom(req));
  if (answer.kind === "refused") return NextResponse.json({ error: answer.error }, { status: answer.status });
  return NextResponse.json({ ok: true });
}
