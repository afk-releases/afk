import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { actorFrom } from "@/lib/actor";
import { ownerFromBody, setOwnerOfTodo } from "@/lib/owners";

type Params = { params: Promise<{ id: string }> };

/**
 * Reassign a todo (AFK-1040): `{ personId }` makes that person its owner,
 * who gets its questions and settles a disagreement, and `{ personId: null }`
 * leaves it unowned, for the first to answer. An Admin of its scope's, as
 * the route manifest says. The new owner must steer there, so its questions
 * reach someone who may answer them. Its sessions are told on their next turn.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const owner = await ownerFromBody(await req.json().catch(() => null), { kind: "product", id: todo.productId });
  if ("error" in owner) return NextResponse.json({ error: owner.error }, { status: 400 });
  const { owner: now } = await setOwnerOfTodo(todo.id, owner.owner, { how: "reassigned", by: await actorFrom(req) });
  return NextResponse.json({ owner: now });
}
