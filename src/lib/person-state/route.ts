import { NextResponse } from "next/server";
import { actorFrom } from "../actor";
import type { Todo } from "../domain/todos";
import { notAPersonRefusal } from "../person-only";
import { sightFrom } from "../access";
import { seesProduct } from "../sight";
import { pressState, readPress, StateRefused, type StartFiler } from "./press";

/**
 * `PATCH /api/todos/[id]` with `{ person }` (AFK-14300): a person's press on
 * where they stand on an Ask or a request. A person's word alone, never a
 * session's, a driver's or a machine's. `start` starts afk's writing of a
 * team request, the route's to hand in. Answers `{ person }`, the state now
 * standing, null for Not started.
 */
export async function personPatch(req: Request, { todo, body, guest, start }: { todo: Todo; body: unknown; guest: boolean; start: StartFiler }): Promise<Response> {
  const refused = notAPersonRefusal(req, "Saying where you stand");
  if (refused) return refused;
  const person = await actorFrom(req);
  if (!person) return NextResponse.json({ error: "Saying where you stand is a signed-in person's press" }, { status: 403 });
  try {
    const press = readPress(body);
    const names = await stewardsOf(todo.productId);
    const sight = sightFrom(req);
    const state = await pressState(todo, press, { person, guest, actorName: (id) => names.get(id) ?? null, sees: (p) => seesProduct(sight, p) }, start);
    return NextResponse.json({ person: state });
  } catch (e) {
    if (e instanceof StateRefused) return NextResponse.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

/** Whether a PATCH's body says where the person stands (`{ person }`), a press of its own. */
export function saysWhereTheyStand(body: unknown): body is { person: unknown } {
  if (typeof body !== "object" || body === null) return false;
  return "person" in body;
}

/** Who can act on a product, by id to name: whom a block on one of our people may name, as Assign… lists them. */
async function stewardsOf(productId: string): Promise<Map<string, string>> {
  const { assignMenu } = await import("../assign");
  const menu = await assignMenu({ kind: "steer", scope: { kind: "product", id: productId } }, null);
  return new Map(menu.people.map((p) => [p.id, p.name]));
}
