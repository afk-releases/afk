import { byPersonIf } from "@/lib/domain/todos";
import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { getProduct } from "@/lib/store/bound/products";
import { isMilestone, ownerElsewhere, parseRowKey, rowOwner, type OrderRow, type PlaceMenu, type PlaceMenuItem } from "@/lib/order";
import type { RoleScope } from "@/lib/domain/jobs";
import { readOrders, type Orders } from "@/lib/order-read";
import { placeItem, PlaceRefused, type ItemSpot } from "@/lib/place";
import { nudgeTick } from "@/lib/ready-sweep";
import { sightFrom } from "@/lib/access";
import { placeMenuItemFor, unhiddenKey, waitingFor } from "@/lib/ref-sight";
import { isHiddenKey } from "@/lib/hidden-key";
import type { Sight } from "@/lib/sight";
import { writtenAt } from "@/lib/written-at";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * An item's ref and title, as the menu names it, cut for the reader through
 * the one decider (`placeMenuItemFor`, over `rowFor`): an epic or milestone
 * homed on a product they can't see is named as Plan names its row.
 */
function named(r: Pick<OrderRow, "key" | "kind" | "epicId" | "todoId" | "journeyId">, orders: Orders, productId: string, sight: Sight): PlaceMenuItem {
  const epic = r.epicId ? orders.epics.get(r.epicId) : undefined;
  const todo = r.todoId ? orders.todos.get(r.todoId) : undefined;
  const journey = r.journeyId ? orders.journeys.get(r.journeyId) : undefined;
  const of = epic ?? todo ?? journey;
  const { owner } = ownerElsewhere(rowOwner(r, orders), productId) as { owner?: RoleScope };
  return placeMenuItemFor({ key: r.key, kind: r.kind, ref: of?.ref ?? null, title: of?.title ?? "" }, owner, sight);
}

/**
 * Place on a todo's or an epic's pane (AFK-3594, P4 of AFK-3553's plan;
 * board *Place on a todo's pane*).
 *
 * GET is what the menu offers: the items placed in the product's Plan, in
 * order, for *After an item…*, and its open milestones for *Into a
 * milestone*, with the item `?item=` names where a press places an epic or
 * a milestone rather than the todo, answered only where it is an item of this
 * product's order. Each is cut to what the reader may see. Read when the
 * menu opens, never on a nudge.
 *
 * POST `{ item: key, at }` is one press, by a person's hand: `at` is `top`,
 * `end`, `{ after: key }` or `{ milestone: todo id }`, as `placeItem` takes
 * them. An item is placed with the rows of its todos' outside needs just
 * ahead of it; *Into a milestone* makes its open todos the milestone's
 * needs, recorded as the person's (AFK-2904). A need that takes a decision
 * is left as it is, and the answer's `waiting` names each with its word, cut
 * for the reader (AFK-12885). Refused with 409 and the reason where the
 * order says no. A press ticks the sweep once answered,
 * so a free slot takes what was placed. An item or an `after` the reader
 * was sent by an opaque key, being homed where they can't see, is read back
 * to its row (`unhiddenKey`, AFK-3785).
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const orders = await readOrders();
  const order = orders.byProduct.get(id);
  const sight = sightFrom(req);
  // Named only where it is one of this product's own items, an epic or milestone holding work here: nothing else on the board is answered by key.
  // An item the pane named by an opaque key, on a product the reader can't see, is read back to the row it stands for (AFK-3785).
  const item = unhiddenKey(new URL(req.url).searchParams.get("item") ?? "", order?.rows.map((r) => r.key) ?? []);
  const asked = order?.rows.find((r) => r.key === item && (r.kind === "epic" || r.kind === "milestone"));
  const menu: PlaceMenu = {
    productName: product.name,
    item: asked ? named(asked, orders, id, sight) : null,
    items: (order?.rows ?? []).filter((r) => r.state === "placed").map((r) => named(r, orders, id, sight)),
    milestones: [...orders.todos.values()]
      .filter((t) => t.productId === id && t.state === "open" && isMilestone(t))
      .map((t) => ({ id: t.id, ref: t.ref, title: t.title })),
  };
  return NextResponse.json(menu);
}

/** `at` as the body sends it, checked. */
function spotOf(at: unknown): ItemSpot | null {
  if (at === "top" || at === "end") return at;
  if (at && typeof at === "object") {
    const o = at as Record<string, unknown>;
    if (typeof o.after === "string" && o.after) return { after: o.after };
    if (typeof o.milestone === "string" && o.milestone) return { milestone: o.milestone };
  }
  return null;
}

export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { item?: unknown; at?: unknown };
  if (typeof body.item !== "string" || !(parseRowKey(body.item) || isHiddenKey(body.item))) {
    return NextResponse.json({ error: "item is an item's key: epic:, milestone:, journey: or todo:" }, { status: 400 });
  }
  const spot = spotOf(body.at);
  if (!spot) return NextResponse.json({ error: "at is top, end, { after: key } or { milestone: todo id }" }, { status: 400 });
  const person = await actorFrom(req);
  // An item the menu or the pane named by an opaque key, on a product the reader can't see, is read back to the row it stands for.
  const opaque = isHiddenKey(body.item) || (typeof spot === "object" && "after" in spot && isHiddenKey(spot.after));
  const keys = opaque ? ((await readOrders()).byProduct.get(id)?.rows.map((r) => r.key) ?? []) : [];
  const item = unhiddenKey(body.item, keys);
  if (!item) return NextResponse.json({ error: "item names an item that isn't in this product's Plan" }, { status: 409 });
  if (typeof spot === "object" && "after" in spot) {
    const after = unhiddenKey(spot.after, keys);
    if (!after) return NextResponse.json({ error: "after names an item that isn't in this product's Plan" }, { status: 409 });
    spot.after = after;
  }
  try {
    const result = await placeItem(id, item, spot, { move: { by: "person" }, actor: byPersonIf(person) });
    nudgeTick();
    return NextResponse.json({ ...result, waiting: waitingFor(result.waiting, sightFrom(req)), writtenAt: writtenAt() });
  } catch (e) {
    if (e instanceof PlaceRefused) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
