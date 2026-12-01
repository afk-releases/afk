import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { AskTickRefused } from "@/lib/domain/ask-ticks";
import { notAPersonRefusal } from "@/lib/person-only";
import { readAskOutputs, tickWithAnswers } from "@/lib/ask-answers";
import { ASK_TICK_BODY_MAX, bodyTooLarge, readCappedJson } from "@/lib/capped-body";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Tick or untick one step of an open ask (AFK-10866): `{ step, done }`,
 * the step numbered from 1, with `answers`, by field name, where the step
 * takes any (AFK-10867): the tick saves them once each passes its field,
 * and refuses, naming the field, where one doesn't or looks like a key.
 * afk keeps who and when; the tick wakes no
 * session and closes nothing, and an ask sent back can't be ticked until
 * its steps come back. A tick is a person's progress on their ask, so a
 * driver's or a proof's steps' tick is refused (the Security standard's
 * *Routes*). A step's output, what a command printed (AFK-10868), comes
 * only this way: the body is at most {@link ASK_TICK_BODY_MAX}, refused
 * before Next copies it (`body-caps.ts`) and again here, unread, and the
 * output is redacted before it is written. Nothing here logs the body.
 * Answers with the todo as it now stands, and its outputs as read now.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Ticking an ask's step");
  if (refused) return refused;
  const { id } = await params;
  const tick = await readTick(req);
  if (tick instanceof NextResponse) return tick;
  try {
    const todo = await tickWithAnswers(id, tick, await actorFrom(req));
    return NextResponse.json({ todo, outputs: await readAskOutputs(todo.id) });
  } catch (err) {
    if (err instanceof AskTickRefused) return NextResponse.json({ error: err.message, ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    throw err;
  }
}

/** The tick the body asks for, read under its cap, or the answer refusing it: 413 past the cap, 400 without a step and whether it is done. */
async function readTick(req: Request): Promise<{ step: number; done: boolean; answers?: unknown } | NextResponse> {
  const read = await readCappedJson(req, ASK_TICK_BODY_MAX);
  if ("tooLarge" in read) return bodyTooLarge(ASK_TICK_BODY_MAX);
  const body = (read.json && typeof read.json === "object" ? read.json : {}) as { step?: unknown; done?: unknown; answers?: unknown };
  if (typeof body.step !== "number" || typeof body.done !== "boolean") {
    return NextResponse.json({ error: "say which step, and whether it is done" }, { status: 400 });
  }
  return { step: body.step, done: body.done, answers: body.answers };
}
