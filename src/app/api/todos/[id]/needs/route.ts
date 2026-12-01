import { byPersonIf } from "@/lib/domain/todos";
import { actorFrom } from "@/lib/actor";
import { NextResponse } from "next/server";
import { sightFrom } from "@/lib/access";
import { removeTodoNeed } from "@/lib/store/bound/needs";
import { getTodo } from "@/lib/store/bound/products";
import { needsOfTodo } from "@/lib/todo-maps";
import { readRoute } from "@/lib/read-memo";
import { needList, needsFor } from "@/lib/ref-sight";
import { behindOf } from "@/lib/inbox";
import { writtenAt } from "@/lib/written-at";
import type { TodoNeed, TodoNeeds } from "@/lib/domain/todos";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One todo's needs edges, by a human hand (AFK-170).
 *
 * A chip's × deletes one, and answers with the edges as they now stand,
 * both ways. Nothing here adds one (AFK-2904): sessions write needs through
 * `add_todo` and `update_todo`, which record who added each, and the × stays
 * because cutting the edge to a won't-do is how a person lets the todo
 * behind it start.
 *
 * GET with `?behind=1` is an Inbox pane opening (AFK-1774): what waits
 * further down than what needs this todo, the list its item counts as *+M*.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (new URL(req.url).searchParams.get("behind")) return NextResponse.json({ behind: await behindOf(todo.id) });
  return NextResponse.json({ needs: await needsOfTodo(todo) });
}, {
  sight: (body: { needs?: TodoNeeds; behind?: TodoNeed[] }, sight) =>
    body.needs ? { ...body, needs: needsFor(body.needs, sight) } : body.behind ? { behind: needList(body.behind, sight) } : body,
});

export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const ref = new URL(req.url).searchParams.get("ref")?.trim() ?? "";
  if (!ref) return NextResponse.json({ error: "ref is the need to cut" }, { status: 400 });
  await removeTodoNeed(byPersonIf(await actorFrom(req)), todo.id, ref);
  return NextResponse.json({ needs: needsFor(await needsOfTodo(todo), sightFrom(req)), writtenAt: writtenAt() });
}
