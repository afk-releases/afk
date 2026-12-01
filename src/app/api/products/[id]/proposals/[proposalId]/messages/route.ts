import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { messageProposalAsPerson } from "@/lib/proposals";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { outsideRequest } from "@/lib/request-note";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

type Params = { params: Promise<{ id: string; proposalId: string }> };

/**
 * A message from a proposal's box (AFK-1951): asking the product manager
 * without redirecting. A person's alone; it reaches the live product manager,
 * or wakes one, naming the proposal, once the reply is on its way (AFK-7883).
 * Proof session's on a fixture board (AFK-9887) is told as its own.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Writing on a proposal");
  if (refused) return refused;
  const { id, proposalId } = await params;
  const body = (await req.json().catch(() => null)) as { body?: unknown } | null;
  const text = typeof body?.body === "string" ? body.body.trim() : "";
  if (!text) return NextResponse.json({ error: "write something to send" }, { status: 400 });
  const long = tooLongWords(text.length, NOTE_MAX);
  if (long) return NextResponse.json({ error: long }, { status: 400 });
  const result = await messageProposalAsPerson(id, proposalId, text, await actorFrom(req), pressedByFrom(req));
  outsideRequest(() => void result.tell());
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, proposal: result.proposal });
}
