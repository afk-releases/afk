import { NextResponse } from "next/server";
import { designCardsFor } from "@/lib/design-cards";
import type { DesignOwner } from "@/lib/designs";

/**
 * The designs one owner holds, as cards (AFK-846): what a todo's pane lists
 * beside its documents, and a product's or a client's Docs page beside its
 * tree (AFK-927). `?todo=` takes a ref or an id; `?product=`, `?client=` and
 * `?session=` an id. An epic owns no designs since AFK-1315 (ADR 0089): its
 * pane names its drawers' from `/api/epics/[id]`.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const todo = q.get("todo");
  const session = q.get("session");
  const product = q.get("product");
  const client = q.get("client");
  const owner: DesignOwner | null = todo
    ? { todoId: todo }
    : session
      ? { sessionId: session }
      : product
        ? { productId: product }
        : client
          ? { clientId: client }
          : null;
  if (!owner) return NextResponse.json({ error: "name a todo, a session, a product or a client" }, { status: 400 });
  try {
    return NextResponse.json({ designs: await designCardsFor(owner) });
  } catch {
    // An owner that names nothing owns no designs.
    return NextResponse.json({ designs: [] });
  }
}
