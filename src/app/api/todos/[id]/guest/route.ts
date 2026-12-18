import { NextResponse } from "next/server";
import { guestAsk } from "@/lib/guest-ask";
import { pressesAsGuest } from "@/lib/guest-acts";
import { getTodo } from "@/lib/store/bound/products";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * An Ask as the Guest it is assigned to reads it in their Inbox's pane
 * (AFK-14304): the Ask whole, its product's name, and the title and product
 * of the work waiting on it, nothing more (`guestAsk`). The gate lets a
 * Guest through only on an open Ask assigned to them; anyone who reads the
 * todo by a role reads it at `GET /api/todos/[id]`, and is answered 404
 * here, so these titles reach the Guest alone.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  const ask = todo && (await pressesAsGuest(req, { kind: "product", id: todo.productId })) ? await guestAsk(todo.id, personIdOf(personFrom(req))) : null;
  return ask ? NextResponse.json(ask) : NextResponse.json({ error: "not found" }, { status: 404 });
}
