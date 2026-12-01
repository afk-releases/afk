import { NextResponse } from "next/server";
import { takeUnownedTodo } from "@/lib/owners";
import { getTodo } from "@/lib/store/bound/products";
import { handBack, restAfterReply } from "@/lib/ask-hand-back";
import { actorFrom } from "@/lib/actor";
import { isClickOp } from "@/lib/click-op";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Send as work… (AFK-464, Decided 5; "An agent can do this" until AFK-10219): the user hands an open ask
 * back as work, from its pane's ⋯ menu. POST `{ reason }`; the reason is
 * required, since it is what the ops manager reads to clear the way.
 * `ask-hand-back.ts` does the rest — the hold off, Ready where its work is,
 * the dated line, the ops manager asked — and a place nudges the sweep.
 * The reply waits only on the press's own writes (AFK-8908): the place and
 * the ops manager's words run once it is on its way, outside the request,
 * since placing reads every product's order and telling can wake a role's
 * session past the door's cut.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) return NextResponse.json({ error: "say why an agent can do it" }, { status: 400 });
  if (todo.hold !== "ask" || todo.state !== "open") {
    return NextResponse.json({ error: `${todo.ref} is not an open ask` }, { status: 409 });
  }
  // Approve already gives a click op's act to afk (AFK-10220): it goes back with a reason, or is declined, never sent as work.
  if (isClickOp(todo)) {
    return NextResponse.json({ error: `${todo.ref} is a click op, which isn't sent as work: send it back with Can't do this…, or decline it with Won't do…` }, { status: 409 });
  }
  // The first Admin to act on an unowned ask owns it (AFK-1040).
  await takeUnownedTodo(todo.id, await actorFrom(req));
  const { todo: now, rest } = await handBack(todo.id, "user", reason, { person: await actorFrom(req) });
  restAfterReply(rest);
  return NextResponse.json({ todo: now });
}
