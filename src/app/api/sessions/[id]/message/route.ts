import { NextResponse } from "next/server";
import { CompactionPending } from "@/lib/session-messages";
import { sessionRevives } from "@/lib/session-revives";
import { liveSessions } from "@/lib/live-sessions";
import { livePresence } from "@/lib/live-presence";
import { parseAttachments, type AttachmentUpload } from "@/lib/attachments";
import { readOrRefusal } from "@/lib/office-read";
import { briefBeforeMessage } from "@/lib/sitting";
import { actorFrom } from "@/lib/actor";
import { isReviveHeld } from "@/lib/revive-hold";
import { startAgain } from "@/lib/start-again";
import { PROOF_SESSION_NAME, pressedByFrom } from "@/lib/proof-session";

type Params = { params: Promise<{ id: string }> };

/**
 * Deliver a message to a session. A dead session — process gone (server
 * restart) or conversation ended/errored — is revived first: the CLI resumes
 * the recorded session id with its full history, and this message becomes the
 * first turn of the revived conversation. `revived: true` tells the client to
 * reconnect its event stream, which is bound to the old process's emitter.
 *
 * `again: true`, with no text, is a person's Start again on a conversation a
 * restart took before its first turn (AFK-5904): it starts afresh under its
 * row with the message that opened it, since there is nothing to resume.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json();
  if (body.again === true) {
    // Start again is a person's, never Proof session's (AFK-9601): it sends no message.
    if (pressedByFrom(req)) return NextResponse.json({ error: `${PROOF_SESSION_NAME} sends a message alone, never Start again` }, { status: 403 });
    try {
      const speaker = await actorFrom(req);
      await startAgain(id, speaker);
      await livePresence.userJoined(id, speaker?.id ?? null);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 410 });
    }
    return NextResponse.json({ ok: true, revived: true });
  }
  if (!body.text || typeof body.text !== "string") {
    return NextResponse.json({ error: "text required" }, { status: 400 });
  }
  // Attached files ride in the same body, base64. Text is still required
  // alongside them — the extension will not send a bare attachment either,
  // and a message that is only a screenshot says nothing about what to do
  // with it.
  const attachments = await uploadsOf(body.attachments);
  if (attachments instanceof Response) return attachments;
  const live = liveSessions.get(id);
  const revived = !live || live.status === "ended" || live.status === "error";
  // Proof session's message on a fixture board (AFK-9601): a peer session's, to a live session alone, never a person's.
  const pressedBy = pressedByFrom(req);
  if (pressedBy) {
    if (revived || attachments.length > 0) {
      return NextResponse.json({ error: `${PROOF_SESSION_NAME}'s message reaches a live session alone, as a peer's, with no attachment` }, { status: 409 });
    }
    await live.receiveProofSessionMessage(body.text, pressedBy);
    return NextResponse.json({ ok: true, revived: false });
  }
  try {
    // A product manager not yet told a sitting is open hears its rules
    // first (AFK-521): the user's words may be the sitting's first input.
    if (!revived) await briefBeforeMessage(id);
    // Who typed it (AFK-1038): their person on the transcript's row, and
    // their name and role in the block the CLI hears it in.
    const speaker = await actorFrom(req);
    await sessionRevives.resume(id, { text: body.text, attachments, speaker });
    // After the resume, so a revived session has its transcript to take the
    // join line; its turn has not ended yet, so the stamp is in before any
    // rest could settle the deck (AFK-448).
    await livePresence.userJoined(id, speaker?.id ?? null);
  } catch (e) {
    // A `/compact` behind one already queued or running (AFK-480): the
    // session is fine, the request is the duplicate, and the composer shows
    // the reason rather than swallowing what was typed.
    // A restored board's held revive (AFK-3342) is a wait, not a gone session.
    if (e instanceof CompactionPending || isReviveHeld(e)) {
      return NextResponse.json({ error: e.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 410 },
    );
  }
  return NextResponse.json({ ok: true, revived });
}

/**
 * A message's files, its Word, Excel and PowerPoint files read as text
 * before anything is sent (AFK-14763), or why it is refused: malformed, or
 * a file the hub can't read, in the reader's words, so the whole send is
 * refused and the composer keeps the draft.
 */
async function uploadsOf(value: unknown): Promise<AttachmentUpload[] | Response> {
  const attachments = parseAttachments(value);
  if (!attachments) {
    return NextResponse.json({ error: "malformed attachments" }, { status: 400 });
  }
  return await readOrRefusal(attachments);
}
