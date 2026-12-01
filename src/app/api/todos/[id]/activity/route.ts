import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { takeOffActivity } from "@/lib/activity";
import { actorFrom } from "@/lib/actor";
import { byPersonIf } from "@/lib/domain/todos";
import { liveSessions } from "@/lib/live-sessions";
import { writtenAt } from "@/lib/written-at";

/**
 * Taking a todo off Activity — **Take off Activity**, on a parked card's `⋯`.
 *
 * Putting one on has no route of its own: ▶ Start is `POST ../sessions` with
 * the `do` mode, and starting a Do is what marks the todo (AFK-154).
 *
 * The slug is `[id]` to match the siblings beside it — Next refuses two
 * different slug names on one dynamic path segment — but `getTodo` takes an id
 * or a ref, so the board keeps speaking AFK-85.
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Take it off: clear the mark. `?stop=false` is End it in the Inbox
 * (AFK-5675), which takes it off with no stop, so it keeps its place in the
 * order; the bare DELETE is the todo menu's Take off Activity, which stops it.
 *
 * Idempotent, and it deliberately does not touch a live session at work, only
 * one still starting (AFK-7395), which a stop ends: its runner never said
 * hello, so it has done nothing, and its pod waiting in its cell would
 * otherwise hold room there for hours. The `⋯` only
 * offers this when nothing is live, because coming off while a session is
 * running is conversational (`end_session` with `stop: true`), but the route
 * does not enforce that: a card whose session this instance cannot see is
 * exactly the case the menu item exists for.
 */
export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // Held by whoever took it off, until a person starts it (AFK-1271),
  // unless End it took it off (AFK-5675): the person is the write's actor either way.
  const person = await actorFrom(req);
  const stop = new URL(req.url).searchParams.get("stop") !== "false";
  await takeOffActivity(byPersonIf(person), todo.id, person, { stop });
  if (stop) for (const live of await liveSessions.startingOn(todo.id)) await live.endByHand({ by: person });
  return NextResponse.json({ ok: true, writtenAt: writtenAt() });
}
