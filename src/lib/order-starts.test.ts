// The order's starts (AFK-1186, AFK-2956, AFK-3591): what Backlog's own
// tests held of `order-starts.ts`, kept when Up next on Activity retired the
// page (AFK-3593) and AFK-3901 its API, since `shownOrder` and `byStart`
// still order a todo's schedule.

import { describe, expect, it } from "vitest";
import type { ListedTodo } from "./domain/todos";
import { byStart, shownOrder } from "./order-starts";
import { epicKey, productOrder, type Placement } from "./order";

let n = 0;
function todo(over: Partial<ListedTodo> = {}): ListedTodo {
  n += 1;
  return {
    id: `t${n}`,
    ref: `T-${n}`,
    productId: "p",
    title: `todo ${n}`,
    state: "open",
    outcome: null,
    creator: "agent",
    creatorSessionId: "do1",
    createdAt: `2026-10-01T00:00:${String(n).padStart(2, "0")}.000Z`,
    onActivityAt: null,
    icedAt: null,
    surfacesOn: null,
    awaits: null,
    hold: null,
    incidentAt: null,
    incident: null,
    epicId: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    milestoneAt: null,
    ...over,
  } as ListedTodo;
}

const NOW = Date.parse("2026-10-16T10:00:00.000Z");
const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

describe("The order's starts (AFK-1186)", () => {
  it("keeps a todo a person stopped in its place, though the sweep skips it", () => {
    const placements = new Map<string, Placement>([
      [epicKey("e1"), { productId: "p", key: epicKey("e1"), position: 1, placedAt: "2026-10-02T00:00:00.000Z", icedAt: null }],
    ]);
    const a = todo({ epicId: "e1" });
    const stopped = todo({ epicId: "e1", stoppedAt: "2026-10-15T00:00:00.000Z" });
    const c = todo({ epicId: "e1" });
    const order = productOrder({
      productId: "p",
      todos: [a, stopped, c],
      epics: new Map([["e1", { id: "e1", ref: "E-1", productId: "p", title: "E", label: null, colour: "blue" as never, creatorSessionId: "x" }]]),
      placements,
    });
    expect(order.sequence.map((t) => t.ref)).toEqual([a.ref, c.ref]);
    expect(shownOrder(order).map((t) => t.ref)).toEqual([a.ref, stopped.ref, c.ref]);
  });

  it("lists the order by start, a held todo just behind the todo before it in the order and what the pace never reaches last", () => {
    const [a, b, held, c, d] = [todo(), todo(), todo({ stoppedAt: at(-1) }), todo(), todo()];
    const starts = { [a.ref]: at(5), [b.ref]: at(1), [held.ref]: null, [c.ref]: null, [d.ref]: at(30) };
    expect(byStart([a, b, held, c, d], starts).map((t) => t.ref)).toEqual([b.ref, held.ref, a.ref, d.ref, c.ref]);
  });

  it("keeps a held todo behind unscheduled todos in its place, rather than leading the order (AFK-2956)", () => {
    const [a, b, held, c] = [todo(), todo(), todo({ stoppedAt: at(-1) }), todo()];
    const starts = { [a.ref]: null, [b.ref]: null, [held.ref]: null, [c.ref]: null };
    expect(byStart([a, b, held, c], starts).map((t) => t.ref)).toEqual([a.ref, b.ref, held.ref, c.ref]);
    // Behind a scheduled todo and an unscheduled one, it stays with the unscheduled one.
    expect(byStart([a, b, held, c], { ...starts, [a.ref]: at(1) }).map((t) => t.ref)).toEqual([a.ref, b.ref, held.ref, c.ref]);
    // Only a held todo that is first in the order leads it.
    expect(byStart([held, a, b], { ...starts, [a.ref]: at(1) }).map((t) => t.ref)).toEqual([held.ref, a.ref, b.ref]);
  });

  it("lists a milestone placed above an epic first, a held todo of the row behind it in its own place (AFK-2956, AFK-3591)", () => {
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const placements = new Map<string, Placement>([
      [`milestone:${m.id}`, { productId: "p", key: `milestone:${m.id}`, position: 0, placedAt: "2026-10-02T00:00:00.000Z", icedAt: null }],
      [epicKey("e1"), { productId: "p", key: epicKey("e1"), position: 1, placedAt: "2026-10-02T00:00:00.000Z", icedAt: null }],
    ]);
    const first = todo({ epicId: "e1" });
    const held = todo({ epicId: "e1", stoppedAt: "2026-10-15T00:00:00.000Z" });
    const need = todo({ creator: "human" });
    const order = productOrder({
      productId: "p",
      todos: [first, held, need, m],
      epics: new Map([["e1", { id: "e1", ref: "E-1", productId: "p", title: "E", label: null, colour: "blue" as never, creatorSessionId: "x" }]]),
      placements,
      needs: new Map([[m.id, [need]]]),
      upkeepShare: 0,
    });
    const shown = shownOrder(order);
    expect(shown.map((t) => t.ref)).toEqual([need.ref, m.ref, first.ref, held.ref]);
    // Nothing has a start yet, as on a product with no pace or todos awaiting their check.
    const starts = Object.fromEntries(shown.map((t) => [t.ref, null]));
    expect(byStart(shown, starts).map((t) => t.ref)).toEqual([need.ref, m.ref, first.ref, held.ref]);
  });
});

describe("The order's starts leave waiting work out (AFK-1186)", () => {
  it("lists a todo whose need nothing placed will meet in Waiting, not the order", () => {
    const placements = new Map<string, Placement>([
      [`todo:a`, { productId: "p", key: "todo:a", position: 1, placedAt: "2026-10-02T00:00:00.000Z", icedAt: null }],
    ]);
    // In an epic not placed yet: a need in upkeep would be pulled to the row's turn (AFK-2245).
    const need = todo({ id: "n", epicId: "e9" });
    const a = todo({ id: "a", creator: "human" });
    const order = productOrder({ productId: "p", todos: [a, need], epics: new Map(), placements, needs: new Map([["a", [need]]]) });
    expect(order.waiting.has("a")).toBe(true);
    expect(shownOrder(order)).toEqual([]);
  });
});
