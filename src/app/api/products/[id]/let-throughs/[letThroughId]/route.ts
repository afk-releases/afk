import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { letThroughAsPerson, sendBackAsPerson } from "@/lib/let-through-answer";
import { readLetThroughPane } from "@/lib/let-throughs-read";
import { notAPersonRefusal } from "@/lib/person-only";
import { readRoute } from "@/lib/read-memo";
import { personFrom } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; letThroughId: string }> };

/** A Do's ask to let a failed line through, as its Inbox pane reads it (AFK-5870). 404 where the product has no such ask. */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, letThroughId } = await params;
  const payload = await readLetThroughPane(id, letThroughId);
  if (!payload) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(payload);
}, { memo: true });

/**
 * A person's answer to a Do's ask to let a failed recording or still
 * through its todo's Accepts (AFK-5870): POST `{ answer: "let_through",
 * words }`, the reason the landing records, or `{ answer: "sent_back",
 * words }`, which go to the Do. A person's press alone: refused to a
 * session's token, a driver and a machine. 409 where it no longer waits.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Letting a failed recording through");
  if (refused) return refused;
  const { id, letThroughId } = await params;
  const body = await req.json().catch(() => ({}));
  const words = typeof body.words === "string" ? body.words : "";
  const who = { by: await actorFrom(req), as: personFrom(req) ?? "person" };
  const result =
    body.answer === "let_through"
      ? await letThroughAsPerson(id, letThroughId, words, who)
      : body.answer === "sent_back"
        ? await sendBackAsPerson(id, letThroughId, words, who)
        : ({ ok: false, status: 400, error: "answer let_through or sent_back" } as const);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ref: result.ref });
}
