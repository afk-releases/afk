import { NextResponse } from "next/server";
import { takeUnownedTodo } from "@/lib/owners";
import { guestAnswer, pressesAsGuest } from "@/lib/guest-acts";
import { actorFrom } from "@/lib/actor";
import { getTodo } from "@/lib/store/bound/products";
import { isSentBack } from "@/lib/holds";
import { hasStep, sendBack } from "@/lib/ask-send-back";
import { ASK_TICK_BODY_MAX, bodyTooLarge, readCappedJson } from "@/lib/capped-body";
import type { Todo } from "@/lib/domain/todos";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * "Can't do this…" (AFK-864): the user sends an open ask back to its asker.
 * POST `{ reason, step?, output? }`; the reason is required, since it is
 * what the ops manager reads to put the steps right. `step` is the step it
 * went wrong at, numbered from 1, and `output` what the command printed
 * (AFK-10869): the body is held to {@link ASK_TICK_BODY_MAX}, as a tick's
 * is, refused before Next copies it (`body-caps.ts`) and again here,
 * unread, and the output is redacted before it is written. Nothing here
 * logs the body. `ask-send-back.ts` does the rest — the stamp, the dated
 * line, the ops manager told — and the ask stays open and keeps holding
 * its work.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await readSendBack(req);
  const refused = body instanceof NextResponse ? body : refusal(todo, body);
  if (refused) return refused;
  const sent = body as SendBack;
  // The first Admin to act on an unowned ask owns it (AFK-1040).
  const person = await actorFrom(req);
  await takeUnownedTodo(todo.id, person);
  const { todo: now } = await sendBack(todo.id, sent.reason, { person, step: sent.step, output: sent.output });
  const answer = NextResponse.json({ todo: now });
  // A Guest it is assigned to is sent only what they read of it (AFK-14304).
  return (await pressesAsGuest(req, { kind: "product", id: todo.productId })) ? guestAnswer(answer) : answer;
}

type SendBack = { reason: string; step: number | null; output: string | null };

/** The send-back the body asks for, read under its cap, or the answer refusing it: 413 past the cap. */
async function readSendBack(req: Request): Promise<SendBack | NextResponse> {
  const read = await readCappedJson(req, ASK_TICK_BODY_MAX);
  if ("tooLarge" in read) return bodyTooLarge(ASK_TICK_BODY_MAX);
  const body = objectOf(read.json);
  return { reason: textOf(body.reason)?.trim() ?? "", step: stepOf(body.step), output: textOf(body.output) };
}

/** The body's fields, where it is an object; none where it isn't. */
function objectOf(json: unknown): { reason?: unknown; step?: unknown; output?: unknown } {
  return json && typeof json === "object" ? json : {};
}

/** A field as text, or null where it is no string. */
function textOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A step as the body gives it: a number, or NaN where it is something else, which no ask has; null where none is given. */
function stepOf(step: unknown): number | null {
  if (step == null) return null;
  return typeof step === "number" ? step : NaN;
}

/** Why this send-back is refused, or null: 400 without a reason or at a step the ask lacks, 409 on anything but an open ask not already sent back. */
function refusal(todo: Todo, sent: SendBack): NextResponse | null {
  if (!sent.reason) return NextResponse.json({ error: "say what happened" }, { status: 400 });
  if (todo.hold !== "ask" || todo.state !== "open") return NextResponse.json({ error: `${todo.ref} is not an open ask` }, { status: 409 });
  if (isSentBack(todo)) return NextResponse.json({ error: `${todo.ref} is already sent back` }, { status: 409 });
  if (!hasStep(todo, sent.step)) return NextResponse.json({ error: `${todo.ref} has no step ${sent.step}` }, { status: 400 });
  return null;
}

