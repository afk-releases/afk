import { NextResponse } from "next/server";
import { PROPOSAL_ANSWERS, type ProposalAnswer } from "@/lib/domain/activity";
import { actorFrom } from "@/lib/actor";
import { answerProposalAsPerson } from "@/lib/proposals";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { outsideRequest } from "@/lib/request-note";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

type Params = { params: Promise<{ id: string; proposalId: string }> };

/**
 * Accept, Reject or Redirect on a proposal in the Inbox (AFK-1951): a
 * person's press alone. It writes the answer on the newest version, then
 * hands it to the product manager naming the proposal: Accept files its
 * build as an epic and places it, Redirect redraws it, Reject closes it.
 * Redirect needs the person's words. 409 where it was settled since. A
 * proposal carrying an Architecture change (AFK-2432) accepts it in the same
 * press, through its Policy approvers gate: 403 for anyone the gate refuses,
 * 202 with the count where it needs more approvals, and 409 where the
 * change can't be written, each with the proposal left open. Whoever is
 * told hears it once the reply is on its way (AFK-7883): telling can wake a
 * role's session, past the door's cut. Proof session's answer on a fixture
 * board (AFK-9887) is told as its own, never the user's.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Answering a proposal");
  if (refused) return refused;
  const { id, proposalId } = await params;
  const body = (await req.json().catch(() => null)) as { outcome?: unknown; note?: unknown } | null;
  const outcome = body?.outcome as ProposalAnswer;
  if (!PROPOSAL_ANSWERS.includes(outcome)) {
    return NextResponse.json({ error: `outcome must be one of ${PROPOSAL_ANSWERS.join(", ")}` }, { status: 400 });
  }
  const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim() : null;
  if (outcome === "redirected" && !note) return NextResponse.json({ error: "say what should change" }, { status: 400 });
  const long = note ? tooLongWords(note.length, NOTE_MAX) : null;
  if (long) return NextResponse.json({ error: long }, { status: 400 });
  const result = await answerProposalAsPerson(id, proposalId, outcome, note, await actorFrom(req), pressedByFrom(req));
  // Outside the person's request, so its statements are the server's own.
  outsideRequest(() => void result.tell());
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  // An Accept short of its architecture's approvals is recorded, and both still wait (AFK-2432).
  if (result.waiting) return NextResponse.json({ ok: true, waiting: result.waiting, proposal: result.proposal }, { status: 202 });
  return NextResponse.json({ ok: true, proposal: result.proposal });
}
