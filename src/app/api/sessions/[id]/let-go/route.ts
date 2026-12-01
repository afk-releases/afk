import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { getSession, holdsTakenFinding } from "@/lib/store/bound/sessions";
import { appendEvent } from "@/lib/session-events";
import { QUESTIONS_TOOL } from "@/lib/transcript";

type Params = { params: Promise<{ id: string }> };

/**
 * Let go of the finding a session took over and ended holding (AFK-304):
 * the Inbox's *Let it go*. It records the `finding_discharged` a card or a
 * filing would have, naming who let it go (History says so), so the guard and the Inbox read
 * it as settled, and wakes nothing. A session no longer holding one answers
 * 200 too: whoever settled it first, the row was asking for exactly that.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getSession(id))) return NextResponse.json({ error: "no such session" }, { status: 404 });
  if (!(await holdsTakenFinding(id, QUESTIONS_TOOL))) return NextResponse.json({ ok: true, held: false });
  await appendEvent(id, "finding_discharged", { tool: "inbox", byPerson: await actorFrom(req) });
  return NextResponse.json({ ok: true, held: true });
}
