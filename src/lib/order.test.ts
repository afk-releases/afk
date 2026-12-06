import { describe, expect, it } from "vitest";
import type { ListedTodo } from "./domain/todos";
import {
  acrossProducts,
  epicKey,
  interleave,
  journeyKey,
  milestoneKey,
  parseRowKey,
  interleaveStartable,
  startsTaken,
  startLane,
  productOrder,
  rowName,
  rowRef,
  todoKey,
  UPKEEP,
  upkeepLane,
  type OrderEpic,
  type OrderExploration,
  type Placement,
} from "./order";
import { placementsFromReady } from "./store/migrations";
import { shownOrder } from "./order-starts";
import { heldFixesOf } from "./order-read";
import { heldKey } from "./range-hold";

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
    creator: "human",
    creatorSessionId: null,
    createdAt: new Date(Date.UTC(2026, 9, 1) + n * 1000).toISOString(),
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

const epic = (id: string, creatorSessionId: string | null = "x1"): OrderEpic => ({
  id, ref: `E-${id}`, productId: "p", title: `Epic ${id}`, label: null, colour: "blue" as OrderEpic["colour"], creatorSessionId,
});
const exploration = (id: string): OrderExploration => ({ id, ref: `X-${id}`, title: `Exploration ${id}` });

function placed(key: string, position: number, over: Partial<Placement> = {}): [string, Placement] {
  return [key, { productId: "p", key, position, placedAt: "2026-10-02T00:00:00.000Z", icedAt: null, ...over }];
}

describe("the order (AFK-1184)", () => {
  it("puts a later exploration's todo in a placed epic's row, where it starts at the epic's place without being placed (AFK-1316)", () => {
    const epics = new Map([["e1", epic("e1", "x1")]]);
    const first = todo({ epicId: "e1", creator: "agent", creatorSessionId: "x1" });
    const later = todo({ epicId: "e1", creator: "agent", creatorSessionId: "x2", createdAt: "2026-10-03T00:00:00.000Z" });
    const behind = todo({ epicId: "x3", creator: "agent", creatorSessionId: "x3" });
    const placements = new Map([placed(epicKey("e1"), 1), placed(epicKey("x3"), 2)]);
    const order = productOrder({ productId: "p", todos: [first, later, behind], epics, placements });
    expect(order.rowOf.get(later.id)).toBe(epicKey("e1"));
    expect(order.rows.map((r) => r.key)).toEqual([epicKey("e1"), epicKey("x3")]);
    expect(order.sequence.map((t) => t.ref)).toEqual([first.ref, later.ref, behind.ref]);
  });

  it("brings an epic whose members all closed back at its old place when a todo is filed into it (AFK-1316)", () => {
    const epics = new Map([["e1", epic("e1", "x1")]]);
    // Its members all closed, the epic has no row; its placement is untouched.
    const placements = new Map([placed(epicKey("x3"), 1), placed(epicKey("e1"), 2), placed(epicKey("x2"), 3)]);
    const before = todo({ epicId: "x3", creator: "agent", creatorSessionId: "x3" });
    const after = todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2" });
    const quiet = productOrder({ productId: "p", todos: [before, after], epics, placements });
    expect(quiet.rows.map((r) => r.key)).toEqual([epicKey("x3"), epicKey("x2")]);
    const correction = todo({ epicId: "e1", creator: "agent", creatorSessionId: "do9" });
    const back = productOrder({ productId: "p", todos: [before, after, correction], epics, placements });
    expect(back.rows.map((r) => [r.key, r.state, r.place])).toEqual([
      [epicKey("x3"), "placed", 1],
      [epicKey("e1"), "placed", 2],
      [epicKey("x2"), "placed", 3],
    ]);
    expect(back.sequence.map((t) => t.ref)).toEqual([before.ref, correction.ref, after.ref]);
  });

  it("starts incidents first, then placed rows in their order with upkeep at its share", () => {
    const a = [1, 2, 3].map(() => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const b = [1, 2, 3].map(() => todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2" }));
    const u = [1, 2].map((i) => todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: i }));
    const unordered = todo({ creator: "agent", creatorSessionId: "do" });
    const incident = todo({ epicId: "x1", incidentAt: "2026-10-05T00:00:00.000Z" });
    const placements = new Map([placed(epicKey("x2"), 1), placed(epicKey("x1"), 2)]);
    const order = productOrder({ productId: "p", todos: [...a, ...b, ...u, unordered, incident], epics: new Map(), placements });
    // b's row is first by hand; at 25%, three roadmap todos, then upkeep.
    expect(order.sequence.map((t) => t.ref)).toEqual([incident, b[0], b[1], b[2], u[0], a[0], a[1], a[2], u[1]].map((t) => t.ref));
    expect(order.upkeep.unordered).toEqual([unordered]);
    expect(order.rows.find((r) => r.key === epicKey("x2"))?.place).toBe(1);
  });

  it("lends upkeep's share to the roadmap when upkeep has nothing, and back", () => {
    expect(interleave([1, 2, 3, 4, 5], [], 25)).toEqual([1, 2, 3, 4, 5]);
    expect(interleave<string>([], ["a", "b"], 25)).toEqual(["a", "b"]);
    expect(interleave<number | string>([1, 2, 3, 4, 5, 6], ["a", "b"], 50)).toEqual([1, "a", 2, "b", 3, 4, 5, 6]);
    // What was started today counts as picks made: three roadmap Dos started, upkeep's turn is now.
    expect(interleave<number | string>([4, 5, 6, 7], ["a"], 25, { main: 3, side: 0 })).toEqual(["a", 4, 5, 6, 7]);
  });

  it("gives upkeep its turn as the roadmap's head starts, counting today's starts", () => {
    const started = [1, 2, 3].map(() => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", onActivityAt: "2026-10-05T00:00:00.000Z" }));
    const queuedRoadmap = [1, 2].map(() => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const u = todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: 1 });
    const order = productOrder({
      productId: "p", todos: [...started, ...queuedRoadmap, u], epics: new Map(),
      placements: new Map([placed(epicKey("x1"), 1)]),
      startedToday: ["roadmap", "roadmap", "roadmap"],
    });
    expect(order.sequence.map((t) => t.ref)).toEqual([u, ...queuedRoadmap].map((t) => t.ref));
  });

  it("leaves out what is stopped, iced, scheduled, waiting, on Activity or held, and an iced row", () => {
    const ok = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" });
    const stopped = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", stoppedAt: "2026-10-05T00:00:00.000Z" });
    const iced = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", icedAt: "2026-10-05T00:00:00.000Z" });
    const scheduled = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", surfacesOn: "2099-01-01" });
    const started = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", onActivityAt: "2026-10-05T00:00:00.000Z" });
    const inIcedRow = todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2" });
    const placements = new Map([placed(epicKey("x1"), 1), placed(epicKey("x2"), 2, { icedAt: "2026-10-05T00:00:00.000Z" })]);
    const order = productOrder({ productId: "p", todos: [ok, stopped, iced, scheduled, started, inIcedRow], epics: new Map(), placements });
    expect(order.sequence).toEqual([ok]);
    expect(order.rows.find((r) => r.key === epicKey("x2"))?.state).toBe("iced");
  });

  it("keeps a placed epic whose open work all waits at its place, and starts that work there when the wait lifts (AFK-1316)", () => {
    const epics = new Map([["e1", epic("e1")]]);
    // Its gate in an epic not placed yet: a need in upkeep would be pulled to the epic's turn (AFK-2245).
    const gate = todo({ epicId: "e9" });
    const waits = todo({ epicId: "e1", awaits: { kind: "written", condition: "the cutover" } });
    const heldByGate = todo({ epicId: "e1" });
    const behindWaiting = todo({ epicId: "e1" });
    const next = todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2" });
    const needs = new Map([[heldByGate.id, [gate]], [behindWaiting.id, [waits]]]);
    const placements = new Map([placed(epicKey("e1"), 1), placed(epicKey("x2"), 2)]);
    const todos = [gate, waits, heldByGate, behindWaiting, next];
    const order = productOrder({ productId: "p", todos, epics, placements, needs });
    const row = order.rows.find((r) => r.key === epicKey("e1"))!;
    expect([row.state, row.place, row.onlyWaiting]).toEqual(["placed", 1, true]);
    expect([...order.waiting].sort()).toEqual([waits.id, heldByGate.id, behindWaiting.id].sort());
    // Placing the gate's row lifts one member: it starts from the epic's place, ahead of the row behind.
    const lifted = new Map([...placements, placed(epicKey("e9"), 3)]);
    const after = productOrder({ productId: "p", todos, epics, placements: lifted, needs });
    expect(after.rows.find((r) => r.key === epicKey("e1"))).toMatchObject({ state: "placed", place: 1, onlyWaiting: false });
    expect(after.waiting.has(heldByGate.id)).toBe(false);
    expect(after.sequence.map((t) => t.ref)).toEqual([heldByGate.ref, behindWaiting.ref, next.ref, gate.ref]);
  });

  it("forgives a loan both ways: the side is never owed more than its next start, nor owes the main lane back (AFK-1325)", () => {
    const R = Array.from({ length: 12 }, (_, i) => i + 1);
    const U = ["a", "b", "c"];
    const runOf = (n: number, lane: "roadmap" | "upkeep") => Array.from({ length: n }, () => lane);
    // 39 roadmap starts while upkeep had nothing: one upkeep start, then one in four, never a catch-up run.
    const lent = startsTaken(runOf(39, "roadmap"), 25);
    expect(interleave<number | string>(R, U, 25, lent).slice(0, 9)).toEqual(["a", 1, 2, 3, "b", 4, 5, 6, "c"]);
    // 20 upkeep starts while the roadmap had nothing: the roadmap goes on in its own rhythm, unpaid.
    const back = startsTaken(runOf(20, "upkeep"), 25);
    expect(interleave<number | string>(R, U, 25, back).slice(0, 8)).toEqual([1, 2, 3, "a", 4, 5, 6, "b"]);
    // Within its share, nothing is forgiven: the day's counts stand.
    expect(startsTaken(["roadmap", "roadmap", "roadmap", "upkeep", "roadmap", "roadmap"], 25)).toEqual({ main: 5, side: 1 });
    expect(startsTaken(["roadmap", "roadmap", "upkeep", "roadmap", "upkeep"], 40)).toEqual({ main: 3, side: 2 });
    // At the edges: none of the starts, or all of them.
    expect(interleave<number | string>([1, 2], ["a"], 0, startsTaken(runOf(9, "upkeep"), 0))).toEqual([1, 2, "a"]);
    expect(interleave<number | string>([1], ["a", "b"], 100, startsTaken(runOf(9, "roadmap"), 100))).toEqual(["a", "b", 1]);
  });

  it("replays 18 Oct: after 39 roadmap starts with upkeep's order empty, upkeep gets one start, then one in four (AFK-1325)", () => {
    const roadmap = Array.from({ length: 12 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const upkeep = Array.from({ length: 4 }, (_, i) => todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: i + 1 }));
    const placements = new Map([placed(epicKey("x1"), 1)]);
    const startedToday: ("roadmap" | "upkeep")[] = Array.from({ length: 39 }, () => "roadmap");
    let todos = [...roadmap, ...upkeep];
    const lanes: string[] = [];
    // The sweep starts the head each time, and each start is counted.
    for (let i = 0; i < 13; i++) {
      const order = productOrder({ productId: "p", todos, epics: new Map(), placements, startedToday });
      const head = order.sequence[0];
      const lane = order.rowOf.get(head.id) === UPKEEP ? "upkeep" : "roadmap";
      lanes.push(lane);
      startedToday.push(lane);
      todos = todos.map((t) => (t.id === head.id ? { ...t, onActivityAt: "2026-10-18T10:00:00.000Z" } : t));
    }
    const U = "upkeep", R = "roadmap";
    expect(lanes).toEqual([U, R, R, R, U, R, R, R, U, R, R, R, U]);
  });

  it("replays 19 Oct: blocked roadmap heads take no turn, so at 20% the starts go four roadmap to one upkeep (AFK-1421)", () => {
    // Two needs under way on Activity, in a row of their own.
    const underWay = [0, 1].map(() => todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2", onActivityAt: "2026-10-17T10:00:00.000Z" }));
    const heads = Array.from({ length: 5 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const behind = Array.from({ length: 12 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const upkeep = Array.from({ length: 12 }, (_, i) => todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: i + 1 }));
    const needs = new Map<string, ListedTodo[]>(heads.map((t, i) => [t.id, [underWay[i < 2 ? 0 : 1]]]));
    const placements = new Map([placed(epicKey("x1"), 1), placed(epicKey("x2"), 2)]);
    const startedToday: ("roadmap" | "upkeep")[] = [];
    let todos = [...underWay, ...heads, ...behind, ...upkeep];
    const lanes: string[] = [];
    for (let i = 0; i < 15; i++) {
      const order = productOrder({ productId: "p", todos, epics: new Map(), placements, needs, upkeepShare: 20, startedToday });
      // The sweep's pick: the first todo in the sequence that can start.
      const pick = order.sequence.find((t) => !order.blocked.has(t.id))!;
      // Backlog's first todo that can start is that pick, the blocked heads listed ahead of it in their lane.
      expect(shownOrder(order).find((t) => !order.blocked.has(t.id))?.ref).toBe(pick.ref);
      expect(heads.every((t) => order.blocked.has(t.id))).toBe(true);
      const lane = order.rowOf.get(pick.id) === UPKEEP ? "upkeep" : "roadmap";
      lanes.push(lane === "upkeep" ? "U" : "R");
      startedToday.push(lane);
      todos = todos.map((t) => (t.id === pick.id ? { ...t, onActivityAt: "2026-10-19T01:00:00.000Z" } : t));
    }
    expect(lanes.join("")).toBe("RRRRURRRRURRRRU");
    // The blocked heads keep their place, ahead of the next todo of their lane.
    const order = productOrder({ productId: "p", todos: [...underWay, ...heads, ...behind, ...upkeep], epics: new Map(), placements, needs, upkeepShare: 20 });
    expect(order.sequence.slice(0, 10).map((t) => t.ref)).toEqual([...heads, ...behind.slice(0, 4), upkeep[0]].slice(0, 10).map((t) => t.ref));
  });

  it("gives no turn to a todo awaiting its readiness check where the product checks one, an incident excepted (AFK-1421)", () => {
    const CHECKED = "2026-10-19T00:00:00.000Z";
    const unchecked = Array.from({ length: 4 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", readinessCheckedAt: null }));
    const checked = Array.from({ length: 4 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", readinessCheckedAt: CHECKED }));
    const u = todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: 1, readinessCheckedAt: CHECKED });
    const incident = todo({ incidentAt: CHECKED, readinessCheckedAt: null });
    // A held row's todo is checked only once placed.
    const held = todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2", readinessCheckedAt: null });
    const input = { productId: "p", todos: [...unchecked, ...checked, u, incident, held], epics: new Map(), placements: new Map([placed(epicKey("x1"), 1)]), upkeepShare: 20 };
    const order = productOrder({ ...input, checksReadiness: true });
    expect(order.sequence.map((t) => t.ref)).toEqual([incident, ...unchecked, ...checked, u].map((t) => t.ref));
    expect([...order.blocked].sort()).toEqual(unchecked.map((t) => t.id).sort());
    // The incident starts unchecked and held work isn't checked yet, so only the rest await their check (AFK-1563).
    expect([...order.unchecked].sort()).toEqual(unchecked.map((t) => t.id).sort());
    // Where the product checks none, every todo takes its turn.
    expect(productOrder(input).blocked.size).toBe(0);
    expect(productOrder(input).unchecked.size).toBe(0);
    expect(productOrder(input).sequence.map((t) => t.ref)).toEqual([incident, ...unchecked, u, ...checked].map((t) => t.ref));
  });

  it("lists a blocked todo with nothing startable behind it in its lane after the rest (AFK-1421)", () => {
    expect(interleaveStartable(["b1", "r1", "b2"], ["u1", "u2"], 50, undefined, (t) => !t.startsWith("b"))).toEqual(["b1", "r1", "u1", "u2", "b2"]);
  });

  it("lists for Backlog the sweep's own sequence, a stopped todo kept just ahead of the next of its lane (AFK-1325)", () => {
    const r = Array.from({ length: 5 }, () => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const stopped = { ...r[1], stoppedAt: "2026-10-18T10:00:00.000Z" };
    const u = todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: 1 });
    const order = productOrder({
      productId: "p", todos: [r[0], stopped, ...r.slice(2), u], epics: new Map(),
      placements: new Map([placed(epicKey("x1"), 1)]), startedToday: ["roadmap", "roadmap"],
    });
    expect(order.sequence.map((t) => t.ref)).toEqual([r[0], u, r[2], r[3], r[4]].map((t) => t.ref));
    expect(shownOrder(order).map((t) => t.ref)).toEqual([r[0], u, stopped, r[2], r[3], r[4]].map((t) => t.ref));
  });

  it("takes products in money: a client's spend today for its weight, then a product's for its pace (AFK-1187)", () => {
    const mk = (id: string) => [1, 2].map(() => todo({ productId: id, epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const p = mk("p");
    const q = mk("q");
    const orders = ["p", "q"].map((id) =>
      productOrder({
        productId: id,
        todos: [...p, ...q].filter((t) => t.productId === id),
        epics: new Map(),
        placements: new Map([[epicKey("x1"), { ...placed(epicKey("x1"), 1)[1], productId: id }]]),
      }),
    );
    const clientOf = new Map([["p", "a"], ["q", "b"]]);
    // Client a has spent $30 for weight 1, b $40 for weight 2: b goes first, though q has more Dos live.
    const money = { clientOf, clientScore: new Map([["a", 30], ["b", 20]]), productScore: new Map<string, number>() };
    expect(acrossProducts(orders, new Map([["q", 3]]), money).map((t) => t.ref)).toEqual([q[0], p[0], q[1], p[1]].map((t) => t.ref));
    // A weight of 0 goes last, whatever it spent.
    const zero = { clientOf, clientScore: new Map([["a", 30], ["b", Infinity]]), productScore: new Map<string, number>() };
    expect(acrossProducts(orders, new Map(), zero)[0].ref).toBe(p[0].ref);
    // One client: the product that has spent least for its pace goes first.
    const one = { clientOf: new Map([["p", "a"], ["q", "a"]]), clientScore: new Map([["a", 30]]), productScore: new Map([["p", 0.8], ["q", 0.2]]) };
    expect(acrossProducts(orders, new Map(), one)[0].ref).toBe(q[0].ref);
  });

  it("takes each product's head in turn across products, incidents first", () => {
    const p = [1, 2].map(() => todo({ productId: "p", epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const q = [1, 2].map(() => todo({ productId: "q", epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const fire = todo({ productId: "q", incidentAt: "2026-10-05T00:00:00.000Z" });
    const orders = ["p", "q"].map((id) =>
      productOrder({
        productId: id,
        todos: [...p, ...q, fire].filter((t) => t.productId === id),
        epics: new Map(),
        placements: new Map([[epicKey("x1"), { ...placed(epicKey("x1"), 1)[1], productId: id }]]),
      }),
    );
    // q has a Do live, so p goes first.
    expect(acrossProducts(orders, new Map([["q", 1]])).map((t) => t.ref)).toEqual([fire, p[0], q[0], p[1], q[1]].map((t) => t.ref));
    // Placed in the same millisecond, the heads' filing breaks the tie, never the product ids.
    expect(acrossProducts(orders).map((t) => t.ref)).toEqual([fire, p[0], q[0], p[1], q[1]].map((t) => t.ref));
  });

  it("retires the Ready mark: rows by their first Ready todo, upkeep's Ready into upkeep's order", () => {
    const explorations = new Map([["x1", exploration("x1")]]);
    // In the order the migration read them: A1, B1, A2, U1, H1.
    const a1 = { id: "a1", productId: "p", epicId: "e1", creator: "human" as const, creatorSessionId: null, createdAt: "" };
    const b1 = { id: "b1", productId: "p", epicId: null, creator: "agent" as const, creatorSessionId: "x1", createdAt: "" };
    const a2 = { ...a1, id: "a2" };
    const u1 = { id: "u1", productId: "p", epicId: null, creator: "agent" as const, creatorSessionId: "do", createdAt: "" };
    const h1 = { id: "h1", productId: "p", epicId: null, creator: "human" as const, creatorSessionId: null, createdAt: "" };
    expect(placementsFromReady([a1, b1, a2, u1, h1], { explorations })).toEqual({
      rows: [
        { productId: "p", key: epicKey("e1"), position: 1 },
        { productId: "p", key: "exploration:x1", position: 2 },
        { productId: "p", key: todoKey("h1"), position: 3 },
      ],
      upkeep: [{ todoId: "u1", position: 1 }],
    });
  });
});

describe("the pull: what placed work waits on in upkeep starts on that work's turn (AFK-2245)", () => {
  const placements = new Map([placed(epicKey("x1"), 1), placed(epicKey("x2"), 2)]);
  const ON = "2026-10-23T10:00:00.000Z";
  function line() {
    const a = [0, 1, 2].map(() => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1" }));
    const b = [0, 1].map(() => todo({ epicId: "x2", creator: "agent", creatorSessionId: "x2" }));
    const u = [1, 2, 3, 4].map((i) => todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: i }));
    const loose = todo({ creator: "agent", creatorSessionId: "do" });
    return { a, b, u, loose, all: [...a, ...b, ...u, loose] };
  }
  const orderOf = (todos: ListedTodo[], needs: Map<string, ListedTodo[]>, over: { startedToday?: ("roadmap" | "upkeep")[] } = {}) =>
    productOrder({ productId: "p", todos, epics: new Map(), placements, needs, upkeepShare: 20, ...over });

  it("puts an upkeep todo the first placed row needs first in the sequence, ordered or not, and out of upkeep's lane", () => {
    const { a, u, loose, all } = line();
    // The first row's third todo needs upkeep's fourth; its second needs one nobody ordered.
    const order = orderOf(all, new Map([[a[2].id, [u[3]]], [a[1].id, [loose]]]));
    // Each just ahead of its row's first todo in line, in the order the walk met them.
    expect(order.sequence.slice(0, 2).map((t) => t.ref)).toEqual([loose, u[3]].map((t) => t.ref));
    expect(order.pulled.get(u[3].id)).toBe(epicKey("x1"));
    expect(order.pulled.get(loose.id)).toBe(epicKey("x1"));
    // It stays upkeep's: its row and its place are as they were.
    expect(order.rowOf.get(u[3].id)).toBe(UPKEEP);
    expect(order.upkeep.ordered.map((t) => t.ref)).toContain(u[3].ref);
    expect(order.inOrder.has(loose.id)).toBe(true);
    // Upkeep's share starts only the rest, so upkeep's Next leaves it out.
    expect(upkeepLane(order).map((t) => t.ref)).toEqual([u[0], u[1], u[2]].map((t) => t.ref));
    // Backlog lists it where the sweep takes it.
    expect(shownOrder(order).slice(0, 2).map((t) => t.id).sort()).toEqual([loose.id, u[3].id].sort());
  });

  it("pulls one needed through a chain of two, the deepest first, through any row", () => {
    const { a, b, u, all } = line();
    // a[0] needs u[2], which needs u[3]; a[1] needs b[1] (the second row's), which needs u[1].
    const needs = new Map([[a[0].id, [u[2]]], [u[2].id, [u[3]]], [a[1].id, [b[1]]], [b[1].id, [u[1]]]]);
    const order = orderOf(all, needs);
    expect([...order.pulled.keys()]).toEqual([u[3].id, u[2].id, u[1].id]);
    expect(order.sequence[0].ref).toBe(u[3].ref);
    expect(order.sequence.slice(0, 3).map((t) => t.ref)).toEqual([u[3], u[2], u[1]].map((t) => t.ref));
  });

  it("pulls for placed work on Activity or awaiting, but not for stopped, scheduled or iced work", () => {
    const { a, u, all } = line();
    const parked = { ...a[0], onActivityAt: ON };
    const awaiting = { ...a[1], awaits: { kind: "colima_restart" as const } } as ListedTodo;
    const stopped = { ...a[2], stoppedAt: ON };
    const todos = all.map((t) => (t.id === a[0].id ? parked : t.id === a[1].id ? awaiting : t.id === a[2].id ? stopped : t));
    const order = orderOf(todos, new Map([[parked.id, [u[3]]], [awaiting.id, [u[2]]], [stopped.id, [u[1]]]]));
    expect([...order.pulled.keys()].sort()).toEqual([u[3].id, u[2].id].sort());
    // Its row has nothing in line, so they go where the row's place falls: ahead of the next row's work.
    expect(order.sequence.slice(0, 2).map((t) => t.id).sort()).toEqual([u[3].id, u[2].id].sort());
    const scheduled = orderOf(all.map((t) => (t.id === a[0].id ? { ...t, surfacesOn: "2099-01-01" } : t)), new Map([[a[0].id, [u[3]]]]));
    expect(scheduled.pulled.size).toBe(0);
  });

  it("pulls no upkeep need that is iced or scheduled itself, so what needs it still waits (AFK-3591)", () => {
    const { a, u, all } = line();
    for (const later of [{ icedAt: ON }, { surfacesOn: "2099-01-01" }]) {
      const need = { ...u[3], ...later, upkeepPosition: null };
      const order = orderOf(all.map((t) => (t.id === need.id ? need : t)), new Map([[a[0].id, [need]]]));
      expect(order.pulled.has(need.id)).toBe(false);
      expect(order.waiting.has(a[0].id)).toBe(true);
    }
  });

  it("pulls the open fixes of a held target a placed todo's delivery wait or await names, and none once the hold ends (AFK-2246)", () => {
    const { a, b, u, all } = line();
    const delivery = { kind: "delivery" as const, target: "hub-infra", repo: "afk-deploy", commit: "c".repeat(40) };
    // a[0] is a Do parked on the delivery, unmet; b[0] awaits it from the Backlog; a[1]'s wait on it is already met.
    const parked = { ...a[0], onActivityAt: ON, waitOn: delivery, waitMetAt: null } as ListedTodo;
    const awaiting = { ...b[0], awaits: delivery } as ListedTodo;
    const met = { ...a[1], waitOn: { ...delivery, target: "hub" }, waitMetAt: ON } as ListedTodo;
    const todos = all.map((t) => (t.id === parked.id ? parked : t.id === awaiting.id ? awaiting : t.id === met.id ? met : t));
    const held = new Map([
      [heldKey("p", "hub-infra"), { productId: "p", target: "hub-infra", reviewId: "r1", fixes: [u[3], u[2]].map((f) => ({ id: f.id, ref: f.ref, title: f.title })) }],
      [heldKey("p", "hub"), { productId: "p", target: "hub", reviewId: "r2", fixes: [{ id: u[1].id, ref: u[1].ref, title: u[1].title }] }],
    ]);
    const heldFixes = heldFixesOf(todos, held);
    expect([...heldFixes.keys()].sort()).toEqual([parked.id, awaiting.id].sort());
    const order = productOrder({ productId: "p", todos, epics: new Map(), placements, needs: new Map(), upkeepShare: 20, heldFixes });
    // Pulled by the first placed row they hold, just ahead of its first todo in line, and out of upkeep's lane.
    expect(order.pulled.get(u[3].id)).toBe(epicKey("x1"));
    expect(order.pulled.get(u[2].id)).toBe(epicKey("x1"));
    expect(order.pulled.has(u[1].id)).toBe(false);
    expect(order.sequence.slice(0, 2).map((t) => t.id).sort()).toEqual([u[3].id, u[2].id].sort());
    expect(upkeepLane(order).map((t) => t.ref)).toEqual([u[0], u[1]].map((t) => t.ref));
    // A row carrying both reads its one live condition, the parked wait (AFK-2556): neither write lets
    // both stand (`conditions.test.ts`), so the await beside it was never live, and the old expectation was wrong.
    const both = { ...a[2], waitOn: { ...delivery, target: "stg" }, waitMetAt: null, awaits: delivery } as ListedTodo;
    expect(heldFixesOf([both, u[3], u[2]], held).get(both.id)).toBeUndefined();
    // A pass ends the hold, and with it the pull: each fix goes back to its upkeep place.
    const ended = productOrder({ productId: "p", todos, epics: new Map(), placements, needs: new Map(), upkeepShare: 20, heldFixes: heldFixesOf(todos, new Map()) });
    expect(ended.pulled.size).toBe(0);
  });

  it("sends one whose need is cut back to its upkeep place", () => {
    const { a, u, all } = line();
    const pulled = orderOf(all, new Map([[a[0].id, [u[1]]]]));
    expect(pulled.sequence[0].ref).toBe(u[1].ref);
    const cut = orderOf(all, new Map());
    const plain = orderOf(all, new Map([[a[2].id, []]]));
    expect(cut.pulled.size).toBe(0);
    expect(cut.sequence.map((t) => t.ref)).toEqual(plain.sequence.map((t) => t.ref));
    // At 20%, upkeep's first todo after four of the Roadmap, its second after four more.
    expect(cut.sequence.map((t) => t.ref).indexOf(u[1].ref)).toBeGreaterThan(cut.sequence.map((t) => t.ref).indexOf(u[0].ref));
  });

  it("leaves upkeep's next turn where it was after a pulled start, and still after its blocker closes", () => {
    const { a, u, all } = line();
    const needs = new Map([[a[0].id, [u[3]]]]);
    const before = orderOf(all, needs);
    const upkeepTurn = (o: ReturnType<typeof orderOf>) => o.sequence.findIndex((t) => !o.pulled.has(t.id) && o.rowOf.get(t.id) === UPKEEP);
    const turn = upkeepTurn(before);
    // The sweep starts the pulled todo, and its start records the Roadmap's lane.
    expect(before.sequence[0].ref).toBe(u[3].ref);
    const running = all.map((t) => (t.id === u[3].id ? { ...t, onActivityAt: ON } : t));
    const after = orderOf(running, needs, { startedToday: ["roadmap"] });
    // One fewer to come ahead of upkeep's turn, and that turn's todo unchanged.
    expect(upkeepTurn(after)).toBe(turn - 1);
    expect(after.sequence[upkeepTurn(after)].ref).toBe(before.sequence[turn].ref);
    // It closes: the need is met, nothing pulls it, and the recorded start still counts as the Roadmap's.
    const closed = orderOf(all.filter((t) => t.id !== u[3].id), new Map(), { startedToday: ["roadmap"] });
    expect(closed.sequence[upkeepTurn(closed)].ref).toBe(before.sequence[turn].ref);
    // At 20%, the pulled start was the first of the Roadmap's four, so upkeep's turn follows three more.
    expect(upkeepTurn(closed)).toBe(3);
    // Read as upkeep's, as the todo's row now says, it would have taken upkeep's turn.
    const misread = orderOf(all.filter((t) => t.id !== u[3].id), new Map(), { startedToday: ["upkeep"] });
    expect(upkeepTurn(misread)).toBeGreaterThan(upkeepTurn(closed));
  });
});


describe("the order holds items: milestones, epics, journeys and a person's own todo (AFK-3591)", () => {
  const needsOf = (pairs: [ListedTodo, ListedTodo[]][]) => new Map(pairs.map(([t, of]) => [t.id, of]));
  const ICED = "2026-10-04T00:00:00.000Z";
  const orderOf = (todos: ListedTodo[], over: Partial<Parameters<typeof productOrder>[0]> = {}) =>
    productOrder({ productId: "p", todos, epics: new Map(), placements: new Map(), upkeepShare: 0, ...over });
  const refs = (ts: readonly ListedTodo[]) => ts.map((t) => t.ref);
  const keys = (o: ReturnType<typeof productOrder>) => o.rows.map((r) => [r.key, r.state]);

  it("puts a todo in no item in upkeep whoever filed it, and a person's own todo in its row only while placed or iced", () => {
    const byPerson = todo({ creator: "human" });
    const byExploration = todo({ creator: "agent", creatorSessionId: "x1" });
    const unrecorded = todo({ creator: null });
    const byLander = todo({ creator: "agent", creatorSessionId: null, filerPart: "lander" });
    const own = todo({ creator: "human" });
    const unplaced = todo({ creator: "human" });
    const placements = new Map([placed(todoKey(own.id), 1), placed(todoKey(unplaced.id), 2, { position: null })]);
    const order = orderOf([byPerson, byExploration, unrecorded, byLander, own, unplaced], { placements });
    for (const t of [byPerson, byExploration, unrecorded, byLander, unplaced]) expect(order.rowOf.get(t.id)).toBe(UPKEEP);
    expect(order.rowOf.get(own.id)).toBe(todoKey(own.id));
    expect(keys(order)).toEqual([[todoKey(own.id), "placed"]]);
    // Nothing named an exploration's row or the unrecorded one: the keys no longer parse.
    expect(parseRowKey("exploration:x1")).toBeNull();
    expect(parseRowKey("unrecorded")).toBeNull();
  });

  it("holds a milestone's needs closure on its product, deepest need first and the milestone last, from any item and upkeep", () => {
    const top = todo({ epicId: "e1" });
    const low = todo({ epicId: "e2" });
    const held = todo({ epicId: "e3" });
    const deep = todo({ creator: "agent", creatorSessionId: "do" });
    const upkeep = todo({ creator: "agent", creatorSessionId: "do" });
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const needs = needsOf([[m, [low, held, upkeep]], [held, [deep]]]);
    const placements = new Map([placed(milestoneKey(m.id), 0), placed(epicKey("e1"), 1), placed(epicKey("e2"), 2)]);
    const order = orderOf([top, low, held, deep, upkeep, m], { needs, placements });
    const row = order.rows.find((r) => r.key === milestoneKey(m.id))!;
    expect([row.kind, row.todoId, row.place]).toEqual(["milestone", m.id, 1]);
    expect(refs(row.todos)).toEqual(refs([low, deep, held, upkeep, m]));
    // Ahead of the epics; a blocked need keeps its place just ahead of the next that can start.
    expect(refs(order.sequence)).toEqual(refs([low, deep, held, upkeep, m, top]));
    // e2 held only `low`, which the milestone above starts: no row, and its position is kept.
    expect(order.rows.map((r) => r.key)).toEqual([milestoneKey(m.id), epicKey("e1")]);
    expect(upkeepLane(order)).toEqual([]);
    expect(startLane(order, upkeep)).toBe("roadmap");
    expect(order.headPlacedAt).toBe("2026-10-02T00:00:00.000Z");
  });

  it("starts a todo two items hold with the higher of them, so moving one moves it", () => {
    const member = todo({ epicId: "e1" });
    const sibling = todo({ epicId: "e1" });
    const journeysOf = new Map([[member.id, ["j1"]]]);
    const epicFirst = orderOf([member, sibling], { journeysOf, placements: new Map([placed(epicKey("e1"), 1), placed(journeyKey("j1"), 2)]) });
    expect(epicFirst.rowOf.get(member.id)).toBe(epicKey("e1"));
    expect(epicFirst.rows.map((r) => r.key)).toEqual([epicKey("e1")]);
    const journeyFirst = orderOf([member, sibling], { journeysOf, placements: new Map([placed(epicKey("e1"), 2), placed(journeyKey("j1"), 1)]) });
    expect(journeyFirst.rowOf.get(member.id)).toBe(journeyKey("j1"));
    expect(journeyFirst.rows.map((r) => [r.key, r.kind, r.journeyId])).toEqual([
      [journeyKey("j1"), "journey", "j1"],
      [epicKey("e1"), "epic", null],
    ]);
    expect(refs(journeyFirst.sequence)).toEqual(refs([member, sibling]));
    // A need two milestones share goes with the higher.
    const shared = todo({ creator: "agent", creatorSessionId: "do" });
    const first = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:09.000Z" });
    const second = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const needs = needsOf([[first, [shared]], [second, [shared]]]);
    const two = orderOf([shared, first, second], { needs, placements: new Map([placed(milestoneKey(first.id), 1), placed(milestoneKey(second.id), 2)]) });
    expect(two.rowOf.get(shared.id)).toBe(milestoneKey(first.id));
  });

  it("lists in Not placed yet a milestone or epic holding work, and a journey only for todos no placed item holds", () => {
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const need = todo({ epicId: "e1" });
    const other = todo({ epicId: "e1", createdAt: "2026-10-09T00:00:00.000Z" });
    const named = todo({ epicId: "e2" });
    const alone = todo({ creator: "human" });
    const journeysOf = new Map([[named.id, ["j1"]], [alone.id, ["j1"]]]);
    const needs = needsOf([[m, [need]]]);
    // Nothing placed: the milestone holds its need ahead of the epic, and the journey only `alone`, since e2 holds `named`.
    const order = orderOf([m, need, other, named, alone], { needs, journeysOf });
    expect(order.rowOf.get(need.id)).toBe(milestoneKey(m.id));
    expect(order.rowOf.get(named.id)).toBe(epicKey("e2"));
    expect(order.rowOf.get(alone.id)).toBe(journeyKey("j1"));
    expect(order.rows.every((r) => r.state === "held")).toBe(true);
    expect(order.sequence).toEqual([]);
    // Placing e2 doesn't take `alone`, so the journey still waits; placing the journey takes both.
    const e2 = orderOf([m, need, other, named, alone], { needs, journeysOf, placements: new Map([placed(epicKey("e2"), 1)]) });
    expect(e2.rows.find((r) => r.key === journeyKey("j1"))?.todos.map((t) => t.ref)).toEqual([alone.ref]);
    const both = orderOf([m, need, other, named, alone], { needs, journeysOf, placements: new Map([placed(journeyKey("j1"), 1)]) });
    expect(refs(both.rows[0].todos)).toEqual(refs([named, alone]));
  });

  it("keeps a milestone in its own row whatever journeys its Journey: line names, and its needs with the highest placed item (AFK-12525)", () => {
    const waiting = todo({ creator: "agent", creatorSessionId: "pm", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const m = todo({ creator: "agent", creatorSessionId: "pm", milestoneAt: "2026-10-30T00:00:02.000Z" });
    const need = todo({ epicId: "e1" });
    const journeysOf = new Map([[waiting.id, ["j1"]], [m.id, ["j1"]], [need.id, ["j1"]]]);
    const needs = needsOf([[m, [need]]]);
    // A person placed the journey's row: each milestone naming it stays in its own row, held.
    const held = orderOf([waiting, m, need], { needs, journeysOf, placements: new Map([placed(journeyKey("j1"), 1)]) });
    expect(held.rowOf.get(waiting.id)).toBe(milestoneKey(waiting.id));
    expect(held.rowOf.get(m.id)).toBe(milestoneKey(m.id));
    for (const t of [waiting, m]) expect(held.rows.find((r) => r.key === milestoneKey(t.id))?.state).toBe("held");
    // So the waiting milestone, which needs nothing, starts no Do on nothing built.
    expect(refs(held.sequence)).toEqual(refs([need]));
    // Its need goes with the highest placed item holding it: the journey's row.
    expect(held.rowOf.get(need.id)).toBe(journeyKey("j1"));
    // Placed itself, the milestone keeps its own row, placed, behind the journey's.
    const both = orderOf([waiting, m, need], { needs, journeysOf, placements: new Map([placed(journeyKey("j1"), 1), placed(milestoneKey(m.id), 2)]) });
    expect(both.rowOf.get(m.id)).toBe(milestoneKey(m.id));
    expect(both.rows.find((r) => r.key === milestoneKey(m.id))?.state).toBe("placed");
    expect(both.rowOf.get(need.id)).toBe(journeyKey("j1"));
    expect(both.rowOf.get(waiting.id)).toBe(milestoneKey(waiting.id));
  });

  it("keeps a todo whose own epic is iced out, and lets an iced milestone or journey free what it holds", () => {
    const inIced = todo({ epicId: "e1" });
    const ready = todo({ epicId: "e2" });
    const iced = todo({ epicId: "e2", icedAt: ICED });
    const under = todo({ epicId: "e2" });
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const needs = needsOf([[m, [inIced, ready, iced]], [iced, [under]]]);
    const placements = new Map([placed(milestoneKey(m.id), 1), placed(epicKey("e1"), 2, { icedAt: ICED }), placed(epicKey("e2"), 3)]);
    const order = orderOf([inIced, ready, iced, under, m], { needs, placements });
    expect(order.rowOf.get(inIced.id)).toBe(epicKey("e1"));
    expect(refs(order.rows[0].todos)).toEqual(refs([ready, m]));
    // An iced need and what only it reaches stay with their epic, and the milestone waits on them.
    expect(order.rowOf.get(under.id)).toBe(epicKey("e2"));
    expect(order.waiting.has(m.id)).toBe(true);
    expect(order.rows.find((r) => r.key === epicKey("e1"))!.state).toBe("iced");
    // Iced, the milestone holds nothing: its needs start with their epic, and it sits iced in its own row.
    const frozen = orderOf([inIced, ready, iced, under, m], {
      needs,
      placements: new Map([placed(milestoneKey(m.id), 1, { icedAt: ICED }), placed(epicKey("e2"), 3)]),
    });
    expect(frozen.rowOf.get(ready.id)).toBe(epicKey("e2"));
    expect(frozen.rows.find((r) => r.key === milestoneKey(m.id))!).toMatchObject({ state: "iced", todos: [m] });
    // An iced journey's todos go to their epic.
    const named = todo({ epicId: "e3" });
    const journey = orderOf([named], {
      journeysOf: new Map([[named.id, ["j1"]]]),
      placements: new Map([placed(journeyKey("j1"), 1, { icedAt: ICED }), placed(epicKey("e3"), 2)]),
    });
    expect(journey.rowOf.get(named.id)).toBe(epicKey("e3"));
  });

  it("counts each open todo once, as proof, running, ready or waiting, with done as given, and the proofs on Activity apart (AFK-6133)", () => {
    const proof = todo({ epicId: "e1", kind: "proof", onActivityAt: "2026-10-05T00:00:00.000Z" });
    const running = todo({ epicId: "e1", onActivityAt: "2026-10-05T00:00:00.000Z" });
    const ready = todo({ epicId: "e1" });
    const dated = todo({ epicId: "e1", surfacesOn: "2099-01-01" });
    const blocked = todo({ epicId: "e1" });
    const order = orderOf([proof, running, ready, dated, blocked], {
      needs: needsOf([[blocked, [ready]]]),
      placements: new Map([placed(epicKey("e1"), 1)]),
      done: new Map([[epicKey("e1"), 7]]),
    });
    expect(order.rows[0].counts).toEqual({ done: 7, proof: 1, proofRunning: 1, running: 1, ready: 1, waiting: 2 });
    expect(order.rows[0].band).toBeNull();
    // Not placed, nothing is ready: it is in no order.
    const held = orderOf([ready], {});
    expect(held.rows[0].counts).toEqual({ done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 1 });
  });

  it("counts upkeep's open todos by status as a row's are, with no done (AFK-3592)", () => {
    const proof = todo({ kind: "proof" });
    const running = todo({ onActivityAt: "2026-10-05T00:00:00.000Z" });
    const ordered = todo({ upkeepPosition: 1 });
    const unordered = todo({});
    const order = orderOf([proof, running, ordered, unordered], {});
    expect(order.upkeep.counts).toEqual({ done: 0, proof: 1, proofRunning: 0, running: 1, ready: 1, waiting: 1 });
  });

  it("drops an item with nothing running or ready to Proving where only proofs are left, else to Waiting, keeping its place", () => {
    const later = "2099-01-01";
    const proofs = [1, 2].map(() => todo({ epicId: "e1", kind: "proof", surfacesOn: later }));
    const mixed = [todo({ epicId: "e2", kind: "proof", surfacesOn: later }), todo({ epicId: "e2", surfacesOn: later })];
    const live = [todo({ epicId: "e3", kind: "proof" })];
    const placements = new Map([placed(epicKey("e1"), 1), placed(epicKey("e2"), 2), placed(epicKey("e3"), 3)]);
    const order = orderOf([...proofs, ...mixed, ...live], { placements });
    expect(order.rows.map((r) => [r.key, r.place, r.band])).toEqual([
      [epicKey("e1"), 1, "proving"],
      [epicKey("e2"), 2, "waiting"],
      [epicKey("e3"), 3, null],
    ]);
    // Once its work can start, it starts from that place.
    const lifted = orderOf([proofs[0], { ...proofs[1], surfacesOn: null }, ...mixed, ...live], { placements });
    expect(lifted.rows[0].band).toBeNull();
    expect(lifted.sequence[0].id).toBe(proofs[1].id);
  });

  it("drops a proof item that needs open work in another row to Waiting, and one whose proofs need nothing open to Proving (AFK-8579)", () => {
    const needed = [todo({ epicId: "e1" }), todo({ epicId: "e1" })];
    const m = todo({ creator: "human", kind: "proof", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const done = todo({ epicId: "e1", state: "closed", outcome: "done" });
    const proof = todo({ epicId: "e2", kind: "proof", surfacesOn: "2099-01-01" });
    const needs = needsOf([[m, needed], [proof, [done]]]);
    const placements = new Map([placed(epicKey("e1"), 1), placed(milestoneKey(m.id), 2), placed(epicKey("e2"), 3)]);
    const order = orderOf([...needed, m, proof], { needs, placements });
    // The milestone's needs show under the epic above it, so its row holds only its own todo, a proof.
    expect(refs(order.rows[1].todos)).toEqual([m.ref]);
    expect(order.rows.map((r) => [r.key, r.band])).toEqual([
      [epicKey("e1"), null],
      [milestoneKey(m.id), "waiting"],
      [epicKey("e2"), "proving"],
    ]);
    expect(order.rows[1].counts).toMatchObject({ proof: 1, waiting: 0 });
    // Once its needs are done, it is proving.
    const met = orderOf([{ ...m, surfacesOn: "2099-01-01" }, proof], { needs: needsOf([[proof, [done]]]), placements });
    expect(met.rows.find((r) => r.key === milestoneKey(m.id))!.band).toBe("proving");
  });

  it("names a milestone's and a journey's row by its ref and title", () => {
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z", title: "Milestone: the line works" });
    const world = {
      epics: new Map([["e1", epic("e1")]]),
      journeys: new Map([["j1", { id: "j1", ref: "J-1", title: "An idea explored and filed as a todo" }]]),
      todos: new Map([[m.id, m]]),
    };
    expect(rowName(parseRowKey(milestoneKey(m.id))!, world)).toBe(`${m.ref} Milestone: the line works`);
    expect(rowName(parseRowKey(journeyKey("j1"))!, world)).toBe("J-1 An idea explored and filed as a todo");
    expect(rowName(parseRowKey(epicKey("e1"))!, world)).toBe("E-e1 Epic e1");
    expect(rowName(parseRowKey(todoKey(m.id))!, world)).toBe(`${m.ref}, filed by hand`);
    // The ref heading each name, carried apart so nothing reads it back out of the words (AFK-13320).
    expect([milestoneKey(m.id), journeyKey("j1"), epicKey("e1"), todoKey(m.id)].map((k) => rowRef(parseRowKey(k)!, world))).toEqual([m.ref, "J-1", "E-e1", m.ref]);
    // A fallback name, with nothing to name it by, has none.
    const none = { epics: new Map(), journeys: new Map(), todos: new Map() };
    expect([milestoneKey("gone"), journeyKey("gone"), epicKey("gone"), todoKey("gone")].map((k) => [rowName(parseRowKey(k)!, none), rowRef(parseRowKey(k)!, none)])).toEqual([
      ["A milestone", undefined],
      ["A journey", undefined],
      ["An epic", undefined],
      ["Filed by hand", undefined],
    ]);
  });

  it("still starts an incident first, and holds it in no item's lane", () => {
    const incident = todo({ epicId: "e1", incidentAt: "2026-10-05T00:00:00.000Z" });
    const a = todo({ epicId: "e1" });
    const top = todo({ epicId: "e2" });
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const placements = new Map([placed(milestoneKey(m.id), 0), placed(epicKey("e2"), 1)]);
    const order = orderOf([top, a, incident, m], { needs: needsOf([[m, [incident, a]]]), placements });
    expect(refs(order.sequence)).toEqual(refs([incident, a, m, top]));
    expect(order.rowOf.get(incident.id)).toBe(epicKey("e1"));
  });

  it("keeps upkeep's share beside a milestone", () => {
    const a = todo({ epicId: "e1" });
    const b = todo({ epicId: "e1" });
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z" });
    const u = [1, 2].map((i) => todo({ creator: "agent", creatorSessionId: "do", upkeepPosition: i }));
    const order = orderOf([a, b, m, ...u], { needs: needsOf([[m, [a, b]]]), placements: new Map([placed(milestoneKey(m.id), 1)]), upkeepShare: 50 });
    expect(refs(order.sequence)).toEqual(refs([a, u[0], b, u[1], m]));
    expect(refs(shownOrder(order))).toEqual(refs([a, u[0], b, u[1], m]));
  });

  it("holds a milestone's need from an epic not placed yet for its readiness check where the product checks one", () => {
    const held = todo({ epicId: "e3", readinessCheckedAt: null });
    const m = todo({ creator: "human", milestoneAt: "2026-10-30T00:00:01.000Z", readinessCheckedAt: null });
    const order = orderOf([held, m], { needs: needsOf([[m, [held]]]), placements: new Map([placed(milestoneKey(m.id), 1)]), checksReadiness: true });
    expect(order.unchecked.has(held.id)).toBe(true);
    expect(order.blocked.has(held.id)).toBe(true);
  });
});

/*
 * AFK-2910, ADR 0101: filing time decides wherever rank did, and a tie in the
 * filing stamp, as a statement writing several rows gives, breaks by the
 * ref's number, never its text and never the order the rows arrive in.
 */
describe("filing order", () => {
  const at = "2026-10-20T00:00:00.000Z";

  it("starts a placed row's todos oldest filed first, whatever order they arrive in", () => {
    const [old, mid, late] = [1, 2, 3].map((d) => todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", createdAt: `2026-10-0${d}T00:00:00.000Z` }));
    const tiedHigh = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", ref: "T-1000", createdAt: at });
    const tiedLow = todo({ epicId: "x1", creator: "agent", creatorSessionId: "x1", ref: "T-999", createdAt: at });
    const order = productOrder({
      productId: "p",
      todos: [tiedHigh, late, tiedLow, mid, old],
      epics: new Map(),
      placements: new Map([placed(epicKey("x1"), 1)]),
    });
    expect(order.sequence.map((t) => t.ref)).toEqual([old, mid, late, tiedLow, tiedHigh].map((t) => t.ref));
  });

  it("starts a todo filed later into a placed epic after its older siblings", () => {
    const epics = new Map([["e1", epic("e1", "x1")]]);
    const [a, b] = [1, 2].map((d) => todo({ epicId: "e1", creator: "agent", creatorSessionId: "x1", createdAt: `2026-10-0${d}T00:00:00.000Z` }));
    const loose = todo({ epicId: "e1", creator: "agent", creatorSessionId: "do9", createdAt: "2026-10-09T00:00:00.000Z" });
    const order = productOrder({ productId: "p", todos: [loose, b, a], epics, placements: new Map([placed(epicKey("e1"), 1)]) });
    expect(order.sequence.map((t) => t.ref)).toEqual([a, b, loose].map((t) => t.ref));
  });

  it("breaks a tie inside upkeep's order by filing", () => {
    const high = todo({ creator: "agent", creatorSessionId: "do1", ref: "T-1000", createdAt: at, upkeepPosition: 1 });
    const low = todo({ creator: "agent", creatorSessionId: "do1", ref: "T-999", createdAt: at, upkeepPosition: 1 });
    const order = productOrder({ productId: "p", todos: [high, low], epics: new Map(), placements: new Map() });
    expect(order.upkeep.ordered.map((t) => t.ref)).toEqual([low.ref, high.ref]);
  });

  it("breaks a tie between incidents marked at once by filing", () => {
    const mark = "2026-10-21T00:00:00.000Z";
    const high = todo({ ref: "T-1000", createdAt: at, incidentAt: mark, incident: "down" });
    const low = todo({ ref: "T-999", createdAt: at, incidentAt: mark, incident: "down" });
    const order = productOrder({ productId: "p", todos: [high, low], epics: new Map(), placements: new Map() });
    expect(order.incidents.map((t) => t.ref)).toEqual([low.ref, high.ref]);
    const other = productOrder({ productId: "q", todos: [], epics: new Map(), placements: new Map() });
    expect(acrossProducts([order, other]).slice(0, 2).map((t) => t.ref)).toEqual([low.ref, high.ref]);
  });

  it("breaks a tie between products' heads by filing, never the product ids", () => {
    const a = todo({ productId: "a", ref: "A-1000", epicId: "x1", creator: "agent", creatorSessionId: "x1", createdAt: at });
    const b = todo({ productId: "b", ref: "B-999", epicId: "x1", creator: "agent", creatorSessionId: "x1", createdAt: at });
    const orders = [a, b].map((t) =>
      productOrder({
        productId: t.productId,
        todos: [t],
        epics: new Map(),
        placements: new Map([[epicKey("x1"), { ...placed(epicKey("x1"), 1)[1], productId: t.productId }]]),
      }),
    );
    expect(acrossProducts(orders).map((t) => t.ref)).toEqual([b.ref, a.ref]);
  });
});
