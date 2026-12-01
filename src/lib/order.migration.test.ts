import { describe, expect, it } from "vitest";
import type { ListedTodo } from "./domain/todos";
import snapshot from "./order.afk-17oct.json";
import { productOrder, type OrderEpic, type OrderExploration, type Placement } from "./order";
import { placementsFromReady } from "./store/migrations";

/**
 * The Ready mark's retirement against afk's real board (AFK-1184's first
 * criterion, as settled with AFK-1123): its open work at 21:10 UTC on 17 Oct
 * 2026, with each todo's Ready mark, listed in that day's rank order,
 * migrated as the migration does, starts every Ready todo — rows in the
 * order of their first Ready todo, each row's todos oldest filed first
 * (AFK-2910). Since AFK-3591 an exploration's row and the unrecorded row
 * retire, so a Ready todo the migration put in one is upkeep now: it starts
 * once the Delivery lead orders it, as any upkeep does.
 */
type Snap = (typeof snapshot.todos)[number];

const todos: ListedTodo[] = snapshot.todos.map((t: Snap) => ({
  id: t.ref,
  ref: t.ref,
  productId: t.product,
  title: t.ref,
  state: "open",
  outcome: null,
  creator: t.creator as ListedTodo["creator"],
  creatorSessionId: t.filer && "session" in t.filer ? t.filer.session! : t.filer ? "gone" : null,
  createdAt: t.createdAt,
  onActivityAt: null,
  icedAt: t.iced ? t.createdAt : null,
  surfacesOn: t.scheduled ? "2099-01-01" : null,
  awaits: t.awaits ? ({ kind: "written", condition: "as on the board" } as ListedTodo["awaits"]) : null,
  hold: null,
  incident: null,
  incidentAt: null,
  epicId: t.epic,
  stoppedAt: null,
  stoppedBy: null,
  upkeepPosition: null,
  milestoneAt: null,
}) as unknown as ListedTodo);
const ready = new Set(snapshot.todos.filter((t: Snap) => t.ready).map((t: Snap) => t.ref));
const explorations = new Map<string, OrderExploration>(
  snapshot.todos.flatMap((t: Snap) =>
    t.filer?.kind === "exploration" ? [[t.filer.session!, { id: t.filer.session!, ref: t.filer.session!, title: "" }] as const] : [],
  ),
);
const epics = new Map<string, OrderEpic>(
  todos.flatMap((t) => (t.epicId ? [[t.epicId, { id: t.epicId, ref: t.epicId, productId: t.productId, title: "", label: null, colour: "blue", creatorSessionId: null } as OrderEpic] as const] : [])),
);

function migrated() {
  const { rows, upkeep } = placementsFromReady(todos.filter((t) => ready.has(t.ref)), { explorations });
  const position = new Map(upkeep.map((u) => [u.todoId, u.position]));
  const placed = todos.map((t) => ({ ...t, upkeepPosition: position.get(t.id) ?? null }));
  const products = [...new Set(todos.map((t) => t.productId))];
  return products.map((productId) =>
    productOrder({
      productId,
      todos: placed.filter((t) => t.productId === productId),
      epics,
      placements: new Map(
        rows
          .filter((r) => r.productId === productId)
          .map((r): [string, Placement] => [r.key, { ...r, placedAt: "2026-10-17T21:10:00.000Z", icedAt: null }]),
      ),
    }),
  );
}

describe("the Ready mark's migration on afk's board of 17 Oct (AFK-1184)", () => {
  const orders = migrated();
  const sequence = orders.flatMap((o) => o.sequence.map((t) => t.ref));
  const upkeep = new Set(orders.flatMap((o) => [...o.upkeep.ordered, ...o.upkeep.unordered].map((t) => t.ref)));

  it("puts every Ready todo in its product's order, or in upkeep where its row retired (AFK-3591)", () => {
    for (const ref of ready) expect(sequence.includes(ref) || upkeep.has(ref), ref).toBe(true);
  });

  it("keeps rows in the order of their first Ready todo, and each row's todos oldest filed first", () => {
    for (const order of orders) {
      const placed = order.rows.filter((r) => r.state === "placed");
      // A row's place came from its first Ready todo in that day's rank, which
      // is the snapshot's order; its todos now start oldest filed first.
      const firstReady = placed.map((r) => Math.min(...r.todos.filter((x) => ready.has(x.ref)).map((x) => todos.findIndex((t) => t.ref === x.ref))));
      expect(firstReady).toEqual([...firstReady].sort((a, b) => a - b));
      for (const r of placed) {
        const filed = r.todos.map((t) => t.createdAt);
        expect(filed).toEqual([...filed].sort());
      }
    }
  });

  it("starts, beside them, only never-Ready todos of the rows it places", () => {
    // Placing a row commits all of it (settled with AFK-1123); nothing in upkeep
    // starts that the migration didn't put in upkeep's order.
    const { rows } = placementsFromReady(todos.filter((t) => ready.has(t.ref)), { explorations });
    for (const o of orders) {
      const placedKeys = new Set(rows.filter((r) => r.productId === o.productId).map((r) => r.key));
      for (const t of o.sequence.filter((x) => !ready.has(x.ref))) expect(placedKeys.has(o.rowOf.get(t.id)!), t.ref).toBe(true);
    }
  });
});
