import { byPersonIf } from "@/lib/domain/todos";
import { actorFrom } from "@/lib/actor";
import { NextResponse } from "next/server";
import { refusal, sightFrom } from "@/lib/access";
import { getTodo } from "@/lib/store/bound/products";
import { iceRowOf, placeTodo, PlaceRefused, unplaceTodo, type WaitingNeed } from "@/lib/place";
import { nudgeTick } from "@/lib/ready-sweep";
import { placingOfTodo } from "@/lib/todo-maps";
import { readOrders } from "@/lib/order-read";
import { placingFor, waitingFor } from "@/lib/ref-sight";
import { seesProduct } from "@/lib/sight";
import type { ListedTodo } from "@/lib/domain/todos";
import { writtenAt } from "@/lib/written-at";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Place, by a human hand (AFK-1184, ADR 0084): the bridge on Backlog until
 * P5's Roadmap page drags rows, and the act P5 builds on. The product
 * manager places epics instead (`place_epic`, `placeEpic` in `place.ts`).
 *
 * POST `{ with: [refs] }` puts this todo's Roadmap row at the end of its
 * product's order — or, in upkeep, the todo at the end of upkeep's order —
 * and the rows of the needs the press named just ahead of it. The server
 * recomputes what comes with it — unmet needs, transitively, open, outside
 * the order and not started — and refuses with 409 when it differs from
 * `with`. The refusal carries the fresh reading, so the button redraws with
 * what a press would now place. A need that takes a decision — iced,
 * scheduled, stopped, parked or won't do — is left as it is, and the
 * answer's `waiting` names each with its word (AFK-12885). A placing ticks the sweep at once, so a free slot
 * takes it, and answers without waiting for it (AFK-1597): the live channel
 * says when the sweep starts something.
 *
 * POST `{ ice: true | false }` ices or thaws the todo's row instead: an iced
 * row starts nothing, and a thawed one is back where it was.
 *
 * DELETE takes the row out of the order, back to *Not placed yet*, and
 * leaves the rows its needs brought along placed.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  let waiting: WaitingNeed[] = [];
  try {
    if (body.ice !== undefined) {
      if (typeof body.ice !== "boolean") return NextResponse.json({ error: "ice is true or false" }, { status: 400 });
      await iceRowOf(byPersonIf(await actorFrom(req)), todo, body.ice);
    } else {
      // Work it needs on a product the reader can't see is placed by someone
      // who can: refused here in words that name none of it (AFK-1131).
      const sight = sightFrom(req);
      // A press decides from the orders as written, not a nudge's shared read (AFK-1814).
      const closure = await placingOfTodo(todo, await readOrders());
      if ([...closure.marks, ...closure.blockedBy].some((n) => !seesProduct(sight, n.productId))) {
        return NextResponse.json(
          { error: "it needs work on a product you can't see, which someone who can must place", placing: placingFor(closure, sight) },
          { status: 409 },
        );
      }
      const named: unknown = body.with ?? [];
      if (!Array.isArray(named) || !named.every((r) => typeof r === "string")) {
        return NextResponse.json({ error: "with is the list of needs the press places" }, { status: 400 });
      }
      // Placing a need's row is a Member's of its product, whichever product that is (AFK-1039).
      for (const ref of named as string[]) {
        const need = await getTodo(ref);
        const refused = need ? refusal(req, "steer", { kind: "product", id: need.productId }, need.ref) : null;
        if (refused) return refused;
      }
      const refs = await Promise.all((named as string[]).map(async (r) => (await getTodo(r))?.ref ?? r));
      ({ waiting } = await placeTodo(byPersonIf(await actorFrom(req)), todo, { withRefs: refs }));
    }
  } catch (e) {
    if (e instanceof PlaceRefused) {
      return NextResponse.json({ error: e.message, placing: await placingSeen(req, todo) }, { status: 409 });
    }
    throw e;
  }
  const now = (await getTodo(todo.id))!;
  const placing = await placingSeen(req, now);
  // The sweep once the answer is worked out, so the two never race for the store (AFK-3676).
  nudgeTick();
  return NextResponse.json({ todo: now, placing, waiting: waitingFor(waiting, sightFrom(req)), writtenAt: writtenAt() });
}

/** Its placing as the reader may see it (AFK-1131). */
async function placingSeen(req: Request, todo: ListedTodo) {
  return placingFor(await placingOfTodo(todo), sightFrom(req));
}

export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  await unplaceTodo(byPersonIf(await actorFrom(req)), todo);
  return NextResponse.json({ todo, placing: await placingSeen(req, todo), writtenAt: writtenAt() });
}
