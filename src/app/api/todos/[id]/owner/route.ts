import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { setOwnerOfTodo } from "@/lib/owners";
import { assignMenu, ownerPatch, todoHolds, todoOwnerChangedBy } from "@/lib/assign";
import { notAPersonRefusal } from "@/lib/person-only";

type Params = { params: Promise<{ id: string }> };

/**
 * Assign… on a todo (AFK-13841): the people who can answer its questions,
 * those who steer at its product, each with what assigning them would hold
 * its Do for (AFK-1053), and who owns it now.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await assignMenu({ kind: "steer", scope: { kind: "product", id: todo.productId } }, todo.owner, await todoHolds(todo.id)));
}

/**
 * Assign a todo (AFK-1040, AFK-13841): `{ personId }` makes that person its
 * owner, who gets its questions and settles a disagreement, and
 * `{ personId: null }` leaves it unowned, for the first to answer. Anyone
 * who steers at its product, as the route manifest says, and never a
 * machine. The new owner must steer there, so its questions reach someone
 * who may answer them. With `from`, the owner the press saw, a change made
 * meanwhile is refused with who made it. Its sessions are told on their
 * next turn.
 */
export async function PATCH(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Assigning work");
  if (refused) return refused;
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  return await ownerPatch(
    req,
    { kind: "product", id: todo.productId },
    (owner, by, onlyIf) => setOwnerOfTodo(todo.id, owner, { how: "reassigned", by }, onlyIf),
    () => todoOwnerChangedBy(todo.id),
  );
}
