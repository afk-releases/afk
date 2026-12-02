import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  AVERAGES_KEPT_VERSION,
  FIRST_GUESS,
  averagesFrom,
  drawn,
  invalidateProjection,
  fullCellUsdPerDay,
  liftAt,
  landerLimit,
  nextOccurrence,
  cellReserve,
  cellUse,
  liveHoursFrom,
  usedSlots,
  queueSlotsFrom,
  project,
  poolHoldOf,
  projectCell,
  projectCellSliced,
  projectionAverages,
  projectionAveragesOf,
  reserveFrom,
  RESERVE_HOURS,
  type CellInput,
  type CellProduct,
  type ProjectedRow,
  type ProjectionInput,
} from "./projection";
import type { ProjectionRecord } from "./store/measures";
import { laneSpendOf, pacedSevenDays, paceHold } from "./pace";
import { poolLimit } from "./pace-words";
import { poolAccounts, poolRefillPerDay, runPool, SCHEDULE_HOLDS, type HoldPlace, type SchedulePool } from "./projection-pool";
import { monthsFrom } from "./limit-share";
import type { PoolMember } from "./account-pick";
import type { Hold } from "./admission";
import type { Account } from "./domain/clients";

const NOW = "2026-10-16T16:00:00.000Z";
const H = 3_600_000;
const at = (h: number) => new Date(Date.parse(NOW) + h * H).toISOString();
// The fixtures' own figures, round running hours, apart from what the first guess reads. With no sizes, every
// todo is weighed by its side of the epic split, as averages from before AFK-3407 were.
const AVERAGES = {
  ...FIRST_GUESS,
  bySize: undefined,
  whole: undefined,
  inEpic: { ...FIRST_GUESS.inEpic, runHours: 1.4, burnHours: 1.4 },
  outside: { ...FIRST_GUESS.outside, runHours: 0.6, burnHours: 0.6 },
};

function input(rows: ProjectedRow[], extra: Partial<ProjectionInput> = {}): ProjectionInput {
  const refs = rows.flatMap((r) => r.todos.map((t) => t.ref));
  return {
    now: NOW,
    rows,
    open: new Set(refs),
    pace: { perDay: 300 },
    averages: AVERAGES,
    ...extra,
  };
}

describe("project", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  const six = () => [{ key: "a", placed: true, todos: ["A1", "A2", "A3", "A4", "A5", "A6"].map((r) => todo(r)) }];

  it("runs as many at once as the cell has slots, each for its class's mean running time (AFK-1445)", () => {
    // 1.4 hours a todo in an epic, three slots: two rounds of three.
    const p = project(input(six(), { slots: 3, pace: { perDay: null } }));
    expect(["A1", "A2", "A3"].map((r) => p.todos[r].startH)).toEqual([0, 0, 0]);
    expect(["A4", "A5", "A6"].map((r) => p.todos[r].startH)).toEqual([1.4, 1.4, 1.4].map((h) => expect.closeTo(h)));
    expect(p.runOutH).toBeCloseTo(2.8);
    expect(p.runOutAt).toBe(at(2.8));
    // With no count, nothing but the pace limits it.
    expect(project(input(six(), { pace: { perDay: null } })).todos.A6.startH).toBe(0);
  });

  it("runs nothing in a cell with no slots, and so never runs out", () => {
    const p = project(input(six(), { slots: 0 }));
    expect(p.todos).toEqual({});
    expect(p.runOutH).toBeNull();
    expect(p.runOutAt).toBeNull();
  });

  it("holds each start to the pace as the sweep does: only once the seven days' spend reaches a week at it (AFK-3595)", () => {
    // $300 a day with nothing spent: the week has room, so every slot starts at once, whatever the Dos burn an hour.
    const p = project(input(six()));
    expect(["A1", "A2", "A3"].map((r) => p.todos[r].startH)).toEqual([0, 0, 0]);
    // $2,100 spent in the hour that began an hour ago fills the week at $300: nothing starts until it rolls off, 168 hours after the middle of its hour.
    const full = project(input(six(), { spentHours: { [at(-1)]: 2100 } }));
    expect(full.todos.A1.startH).toBeCloseTo(167.5);
  });

  it("starts nothing held, and says where a held row would land if placed last", () => {
    const rows = [
      { key: "a", placed: true, todos: [todo("A1")] },
      { key: "h", placed: false, todos: [todo("H1"), todo("H2")] },
    ];
    const p = project(input(rows, { slots: 2 }));
    expect(p.todos.H1).toBeUndefined();
    const held = p.rows[1];
    expect(held.segments).toEqual([]);
    // Its $31.20 at $12.50 an hour outlasts its 2.8 hours over two slots.
    expect(held.ifPlacedLast).toEqual({ fromH: expect.closeTo(1.4), toH: expect.closeTo(1.4 + 31.2 / 12.5) });
  });

  it("gives a Do running now half its class's mean, and waits for what a todo needs", () => {
    const rows = [{ key: "a", placed: true, todos: [todo("A1", { needs: ["A2"] }), todo("A2", { startedAt: at(-30), underWay: "running" })] }];
    const ample = project(input(rows));
    expect(ample.todos.A2).toMatchObject({ startH: 0, endH: 0.7, underWay: true });
    expect(ample.todos.A1.startH).toBeCloseTo(0.7);
    expect(ample.rows[0]).toMatchObject({ beganBefore: true, runningNow: true });
    // At $1 a day the running Do's $7.80 fills the week's $7, so A1 waits until it rolls off, 168 hours after it was spent (AFK-3595).
    expect(project(input(rows, { pace: { perDay: 1 } })).todos.A1.startH).toBeCloseTo(168.35);
  });

  it("clears a need on an ask after the median ask, and holds one on unplaced work for good", () => {
    const rows = [
      { key: "a", placed: true, todos: [todo("A1", { needs: ["ASK-1"] }), todo("A2", { needs: ["H1"] })] },
      { key: "h", placed: false, todos: [todo("H1")] },
    ];
    const p = project(input(rows, { open: new Set(["A1", "A2", "H1", "ASK-1"]), asks: new Set(["ASK-1"]) }));
    expect(p.todos.A1.startH).toBeCloseTo(AVERAGES.inboxHours.ask);
    expect(p.todos.A2).toBeUndefined();
    expect(p.rows[0].waits).toEqual([{ ref: "A2", until: null }]);
    expect(p.runOutH).toBeCloseTo(1.4 + 1.4);
    // A need on a todo that is not open, here or on another product, is met.
    expect(project(input([{ key: "a", placed: true, todos: [todo("A1", { needs: ["DONE-1"] })] }])).todos.A1.startH).toBe(0);
  });

  it("leaves waiting work out of the order and its cost", () => {
    const rows = [
      { key: "a", placed: true, todos: [todo("A1", { waitsUntil: "2026-10-20" }), todo("A2", { waiting: true }), todo("A3")] },
    ];
    const p = project(input(rows));
    expect(Object.keys(p.todos)).toEqual(["A3"]);
    expect(p.rows[0].usd).toBe(16);
    expect(p.rows[0].waits).toEqual([
      { ref: "A1", until: "2026-10-20" },
      { ref: "A2", until: null },
    ]);
  });

  /* AFK-1563: the sweep starts nothing awaiting its readiness check, so neither does the schedule. */
  it("gives a todo still awaiting its readiness check no start, and marks its wait as the check", () => {
    const rows = [{ key: "a", placed: true, todos: [todo("A1", { checking: true }), todo("A2"), todo("A3", { needs: ["A1"] })] }];
    const p = project(input(rows, { slots: 1 }));
    // A2 takes the one slot at once; the unchecked A1 never starts, nor what needs it.
    expect(Object.keys(p.todos)).toEqual(["A2"]);
    expect(p.todos.A2.startH).toBe(0);
    // Its cost is left out, as a wait's is: A2 and A3, $15.60 each.
    expect(p.rows[0].usd).toBe(31);
    expect(p.rows[0].waits).toEqual([
      { ref: "A1", until: null, checking: true },
      { ref: "A3", until: null },
    ]);
    // Once checked it is scheduled like any other.
    const checked = project(input([{ key: "a", placed: true, todos: [todo("A1"), todo("A2")] }], { slots: 1 }));
    expect(checked.todos.A1.startH).toBe(0);
  });

  it("draws work, and a dashed stretch where nothing in the row runs, the median waits on you a todo puts in among it", () => {
    const rows = [
      { key: "a", placed: true, todos: [todo("A1"), todo("A2", { needs: ["B1"] })] },
      { key: "b", placed: true, todos: [todo("B1", { needs: ["A1"] })] },
    ];
    expect(project(input(rows)).rows[0].segments).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.4) },
      { kind: "idle", fromH: expect.closeTo(1.4), toH: expect.closeTo(2.8) },
      { kind: "work", fromH: expect.closeTo(2.8), toH: expect.closeTo(4.2) },
    ]);
    // Where the median todo puts one question in the Inbox, it waits a median
    // question after running, holding no slot, and what needs it waits too.
    // The Roadmap draws that wait as nothing running (AFK-3147).
    const asking = { ...AVERAGES, inEpic: { ...AVERAGES.inEpic, waitsPerTodo: 1 } };
    const p = project(input(rows, { averages: asking, slots: 1 }));
    expect(p.rows[0].segments).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.4) },
      { kind: "idle", fromH: expect.closeTo(1.4), toH: expect.closeTo(5.2) },
      { kind: "work", fromH: expect.closeTo(5.2), toH: expect.closeTo(6.6) },
      { kind: "idle", fromH: expect.closeTo(6.6), toH: expect.closeTo(7.8) },
    ]);
    expect(p.todos.A1.spans.map((x) => x.kind)).toEqual(["work", "you"]);
  });

  it("gives each todo's start and the horizons", () => {
    const p = project(input(six(), { todayEnds: at(1), slots: 5, pace: { perDay: null } }));
    expect(p.todos.A1).toMatchObject({ startsAt: NOW });
    expect(p.todos.A6).toMatchObject({ startsAt: at(1.4) });
    expect(p.horizons.today).toEqual(["A1", "A2", "A3", "A4", "A5"]);
    expect(p.horizons.week).toHaveLength(6);
  });

  it("takes the rows and upkeep as the one order the sweep starts in (AFK-1325)", () => {
    const upkeep = [todo("U1", { inEpic: false }), todo("U2", { inEpic: false })];
    const open = new Set(["A1", "A2", "A3", "A4", "A5", "A6", "U1", "U2"]);
    const order = ["A1", "A2", "A3", "U1", "A4", "A5", "A6", "U2"];
    const p = project(input(six(), { upkeep, open, order, slots: 4, pace: { perDay: null } }));
    expect(p.todos.U1).toMatchObject({ startH: 0, row: null });
    expect(p.todos.A4.startH).toBeGreaterThan(0);
    expect(p.upkeepUsd).toBe(11);
    // Without an order, the rows' todos go before upkeep's.
    const plain = project(input(six(), { upkeep, open, slots: 4, pace: { perDay: null } }));
    expect(plain.todos.A4.startH).toBe(0);
    expect(plain.todos.U1.startH).toBeGreaterThan(0);
  });

  it("lends a turn the order's head can't use to the next (decision 41)", () => {
    const rows = [{ key: "a", placed: true, todos: [todo("A1", { needs: ["X"] })] }];
    const upkeep = [todo("U1", { inEpic: false })];
    const p = project(input(rows, { upkeep, open: new Set(["A1", "U1", "X"]), order: ["A1", "U1"], slots: 1 }));
    expect(p.todos.U1.startH).toBe(0);
    expect(p.todos.A1).toBeUndefined();
  });

  it("starts nothing new while the last seven days' spend has reached a week at the pace, until it rolls off (AFK-3595)", () => {
    // $10 a day is $70 a week, all of it spent in the hour that began 164
    // hours ago: nothing starts until it rolls off, 168 hours after the
    // middle of its hour, so no midnight opens a fresh week.
    const rows = [{ key: "a", placed: true, todos: [todo("A1", { inEpic: false }), todo("A2", { inEpic: false })] }];
    const p = project(input(rows, { pace: { perDay: 10 }, spentHours: { [at(-164)]: 70 } }));
    expect(p.todos.A1.startH).toBeCloseTo(4.5);
    // An hour at the window's very edge is in it now and rolls off at once, so it holds nothing for long, and never for good.
    expect(project(input(rows, { pace: { perDay: 10 }, spentHours: { [at(-169)]: 70 } })).todos.A1.startH).toBeCloseTo(0);
  });

  it("accrues overhead into the window, so a pace it fills starts nothing, and one it doesn't fill waits on it (AFK-1946)", () => {
    const rows = [{ key: "a", placed: true, todos: [todo("A1", { inEpic: false }), todo("A2", { inEpic: false })] }];
    // $12 a day of overhead more than fills a $10 pace: once the window holds it, nothing new ever starts.
    const full = project(input(rows, { pace: { perDay: 10 }, overheadPerDay: 12, spentHours: { [at(-1)]: 70 } }));
    expect(full.todos).toEqual({});
    expect(full.runOutH).toBeNull();
    // $6 a day of overhead and the week's $70 spent an hour ago: A1 waits for
    // that $70 to roll off, then the window holds about $42 of overhead and starts it.
    const some = project(input(rows, { pace: { perDay: 10 }, overheadPerDay: 6, spentHours: { [at(-1)]: 70 } }));
    expect(some.todos.A1.startH).toBeCloseTo(167.5);
  });
});

describe("the projection and the gate, on one model (AFK-1946)", () => {
  it("agrees with the gate on a week of uneven spend with overhead, as spend rolls off mid-schedule (AFK-3595)", () => {
    const rows = [{ key: "a", placed: true, todos: [{ ref: "A1", inEpic: false }] }];
    const world = { epics: new Map(), explorations: new Map(), placements: new Map() };
    // The last seven days, uneven: $360 in the hour 167 hours ago ($240 of
    // it a todo's), $60 of overhead three days ago, $280 of a todo's two hours ago.
    const todoRow = {
      todoId: "t", productId: "p", epicId: null, creator: "agent" as const, creatorSessionId: null, filerPart: null, createdAt: at(-200), incidentAt: null,
      lane: "roadmap" as const, todayUsd: 280, weekUsd: 520, sevenDaysUsd: 520, hours: { [at(-2)]: 280 }, weekHours: { [at(-167)]: 240, [at(-2)]: 280 },
    };
    const totals = [{ productId: "p", hours: { [at(-2)]: 280 }, weekHours: { [at(-167)]: 360, [at(-72)]: 60, [at(-2)]: 280 } }];
    const spend = laneSpendOf([todoRow], () => world, totals).get("p")!;
    expect(spend.sevenDays.overhead).toBe(180);
    const pace = { perDay: 100 };
    const overheadPerDay = 24;
    const gate = (t: number) => {
      // The window at t hours on: what is left of the seed, and the overhead accrued since.
      const seed = Object.entries(spend.pacedHours).filter(([h]) => (Date.parse(h) - Date.parse(NOW)) / H + 0.5 > t - 168);
      const sevenDaysUsd = seed.reduce((n, [, usd]) => n + usd, 0) + (overheadPerDay / 24) * t;
      return paceHold({ perDay: pace.perDay, sevenDaysUsd, incidentWeekUsd: 0, incident: false });
    };
    // Now, the gate holds what the window holds: $700 of a week at $100 a day.
    expect(pacedSevenDays(spend)).toBe(700);
    expect(gate(0)).toBe("the last 7 days spent $700, a week at $100 a day");
    const p = project(input(rows, { pace, overheadPerDay, spentHours: spend.pacedHours }));
    // The projection starts A1 the moment the gate would: once the $360 rolls off, 1.5 hours on.
    expect(p.todos.A1.startH).toBeCloseTo(1.5);
    expect(gate(1.4)).not.toBeNull();
    expect(gate(1.5)).toBeNull();
  });
});

describe("projectCell, a fixture cell (AFK-1445)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  const product = (productId: string, clientId: string, refs: string[], more: Partial<CellProduct> = {}): CellProduct => ({
    productId,
    clientId,
    rows: [{ key: `${productId}-row`, placed: true, todos: refs.map((r) => todo(r)) }],
    open: new Set(refs),
    pace: { perDay: null },
    averages: AVERAGES,
    ...more,
  });

  it("shares a slot-bound cell by the clients' weights, in the order across products", () => {
    // Shop's client weighs 2 and Bar's 1, three slots: two of Shop's and one of Bar's at a time.
    const shop = product("shop", "acme", ["S1", "S2", "S3", "S4"]);
    const bar = product("bar", "brew", ["B1", "B2", "B3", "B4"]);
    const order = ["S1", "B1", "S2", "B2", "S3", "B3", "S4", "B4"];
    const cell = projectCell({ now: NOW, slots: 3, weights: new Map([["acme", 2], ["brew", 1]]), products: [shop, bar], order });
    const s = cell.get("shop")!;
    const b = cell.get("bar")!;
    expect([s.todos.S1.startH, s.todos.S2.startH, b.todos.B1.startH]).toEqual([0, 0, 0]);
    expect(b.todos.B2.startH).toBeCloseTo(1.4);
    expect(s.todos.S3.startH).toBeCloseTo(1.4);
    expect(s.runOutH).toBeCloseTo(2.8);
    // Once Shop has nothing to start, its share is lent: B3 and B4 run side by side.
    expect(b.todos.B3.startH).toBeCloseTo(2.8);
    expect(b.todos.B4.startH).toBeCloseTo(2.8);
    expect(b.runOutH).toBeCloseTo(4.2);
    // Each product reads its own todos only.
    expect(Object.keys(s.todos).sort()).toEqual(["S1", "S2", "S3", "S4"]);
    // Equal weights: one at a time each, in the order.
    const even = projectCell({ now: NOW, slots: 2, products: [shop, bar], order });
    expect([even.get("shop")!.todos.S1.startH, even.get("bar")!.todos.B1.startH]).toEqual([0, 0]);
  });

  it("starts an incident first, whoever's it is", () => {
    const shop = product("shop", "acme", ["S1"]);
    const bar = product("bar", "brew", [], { incidents: [todo("I1", { inEpic: false })], open: new Set(["I1"]) });
    const cell = projectCell({ now: NOW, slots: 1, products: [shop, bar], order: ["I1", "S1"] });
    expect(cell.get("bar")!.todos.I1.startH).toBe(0);
    expect(cell.get("shop")!.todos.S1.startH).toBeCloseTo(0.6);
  });

  it("projects each kind of work under way, and Inbox waits at the median", () => {
    const rows = [
      {
        key: "r",
        placed: true,
        todos: [
          // Running now: half of 1.4 hours left.
          todo("RUN", { startedAt: at(-3), underWay: "running" }),
          // Resting on its question in the Inbox: one median question (1.2 h), however long it has waited, then half the mean.
          todo("ASKING", { startedAt: at(-50), underWay: "resting", inbox: true }),
          // Resting on a todo it needs: after it.
          todo("NEEDING", { startedAt: at(-5), underWay: "resting", needs: ["RUN"] }),
          // Resting on an ask it needs: one median ask (1.4 h).
          todo("ON-ASK", { startedAt: at(-5), underWay: "resting", needs: ["ASK-1"] }),
          // Resting for no reason the record names: the median rest that ended in a wake.
          todo("RESTING", { startedAt: at(-2), underWay: "resting" }),
          // Resting on a clock: at its clock.
          todo("CLOCK", { startedAt: at(-2), underWay: "resting", restUntil: at(3) }),
        ],
      },
    ];
    const open = new Set(["RUN", "ASKING", "NEEDING", "ON-ASK", "RESTING", "CLOCK", "ASK-1"]);
    const p = projectCell({
      now: NOW,
      slots: 10,
      products: [product("shop", "acme", [], { rows, open, asks: new Set(["ASK-1"]) })],
    }).get("shop")!;
    expect(p.todos.RUN).toMatchObject({ startH: 0, endH: 0.7, underWay: true });
    expect(p.todos.ASKING.spans).toEqual([
      { kind: "you", fromH: 0, toH: 1.2 },
      { kind: "work", fromH: 1.2, toH: expect.closeTo(1.9) },
    ]);
    expect(p.todos.NEEDING.spans).toEqual([{ kind: "work", fromH: 0.7, toH: expect.closeTo(1.4) }]);
    expect(p.todos["ON-ASK"].spans).toEqual([
      { kind: "you", fromH: 0, toH: 1.4 },
      { kind: "work", fromH: 1.4, toH: expect.closeTo(2.1) },
    ]);
    expect(p.todos.RESTING.spans).toEqual([{ kind: "work", fromH: 0.1, toH: expect.closeTo(0.8) }]);
    expect(p.todos.CLOCK.spans).toEqual([{ kind: "work", fromH: expect.closeTo(3), toH: expect.closeTo(3.7) }]);
    expect(Object.values(p.todos).every((x) => x.underWay && x.startH === 0)).toBe(true);
    // A rest that is due revives ahead of new work, in its slot.
    const tight = projectCell({
      now: NOW,
      slots: 1,
      products: [
        product("shop", "acme", [], {
          rows: [{ key: "r", placed: true, todos: [todo("NEW"), todo("BACK", { startedAt: at(-1), underWay: "resting" })] }],
          open: new Set(["NEW", "BACK"]),
        }),
      ],
    }).get("shop")!;
    expect(tight.todos.NEW.startH).toBe(0);
    expect(tight.todos.BACK.spans[0].fromH).toBeCloseTo(1.4);
  });

  it("holds the work under way outside the order in its slots, and shows it nowhere", () => {
    const shop = product("shop", "acme", ["S1"], { elsewhere: [todo("X1", { startedAt: at(-1), underWay: "running" })] });
    const p = projectCell({ now: NOW, slots: 1, products: [shop] }).get("shop")!;
    expect(p.todos.S1.startH).toBeCloseTo(0.7);
    expect(p.rows[0].segments.some((s) => s.fromH === 0 && s.kind === "work")).toBe(false);
  });

  it("says what a cell spends a day with every slot full", () => {
    // Five slots of in-epic work: $15.60 every 1.4 hours each, around the clock.
    expect(fullCellUsdPerDay(5, [{ inEpic: true }], AVERAGES)).toBeCloseTo((5 * 24 * 15.6) / 1.4);
    expect(fullCellUsdPerDay(5, [], AVERAGES)).toBeCloseTo((5 * 24 * 15.6) / 1.4);
    expect(fullCellUsdPerDay(2, [{ inEpic: true }, { inEpic: false }], AVERAGES)).toBeCloseTo((2 * 24 * (15.6 + 5.5)) / (1.4 + 0.6));
  });
});

describe("the reserve for work filed later (AFK-1474)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  const shop = (refs: string[], more: Partial<CellProduct> = {}): CellProduct => ({
    productId: "shop",
    clientId: "acme",
    rows: [{ key: "row", placed: true, todos: refs.map((r) => todo(r)) }],
    open: new Set(refs),
    pace: { perDay: null },
    averages: AVERAGES,
    ...more,
  });
  const six = ["A1", "A2", "A3", "A4", "A5", "A6"];

  it("schedules a fixture cell with a reserve: each slot gives the line what is left of its time", () => {
    // Half of every slot's first day kept back: a 1.4-hour run takes 2.8 hours, three slots, two rounds.
    const reserve = [{ h: 24, share: 0.5 }];
    const p = projectCell({ now: NOW, slots: 3, products: [shop(six)], reserve }).get("shop")!;
    expect(["A1", "A2", "A3"].map((r) => p.todos[r].startH)).toEqual([0, 0, 0]);
    expect(p.todos.A1.endH).toBeCloseTo(2.8);
    expect(p.todos.A4.startH).toBeCloseTo(2.8);
    expect(p.runOutH).toBeCloseTo(5.6);
    // No todo is invented: the schedule holds the line's six and no more.
    expect(Object.keys(p.todos).sort()).toEqual(six);
    // With none kept back it is as before.
    expect(projectCell({ now: NOW, slots: 3, products: [shop(six)], reserve: [] }).get("shop")!.runOutH).toBeCloseTo(2.8);
  });

  it("keeps back the share for each hour ahead, joining the windows measured", () => {
    // Nothing kept back in the first 2 hours, a quarter of the first 4: the 2 hours to 4 give the line 1.
    const reserve = [{ h: 2, share: 0 }, { h: 4, share: 0.25 }, { h: 48, share: 0.9 }];
    const p = projectCell({ now: NOW, slots: 1, products: [shop(["A1", "A2"])], reserve }).get("shop")!;
    expect(p.todos.A1.endH).toBeCloseTo(1.4);
    // A2 runs 0.6 of its 1.4 hours by 2 h, and the rest at half an hour of line time an hour.
    expect(p.todos.A2.endH).toBeCloseTo(2 + 0.8 / 0.5);
  });

  it("never keeps back more than the most measured, so a share that falls as windows lengthen still moves the line", () => {
    // Half of a day, nine tenths of two: the second day gives the line a tenth, not less than nothing.
    const reserve = [{ h: 24, share: 0.5 }, { h: 48, share: 0.9 }];
    const long = (ref: string) => ({ ref, inEpic: true });
    const averages = { ...AVERAGES, inEpic: { ...AVERAGES.inEpic, runHours: 13 } };
    const p = projectCell({ now: NOW, slots: 1, products: [shop([], { rows: [{ key: "row", placed: true, todos: [long("L1")] }], open: new Set(["L1"]), averages })], reserve }).get("shop")!;
    // 12 hours of line time by 24 h, then a tenth an hour: 13 hours at 34 h.
    expect(p.todos.L1.endH).toBeCloseTo(34);
  });

  it("moves a held row's place if placed last by the same reserve", () => {
    const held = { key: "held", placed: false, todos: [todo("H1")] };
    const p = projectCell({
      now: NOW,
      slots: 1,
      products: [shop(["A1"], { rows: [{ key: "row", placed: true, todos: [todo("A1")] }, held], open: new Set(["A1", "H1"]) })],
      reserve: [{ h: 24, share: 0.5 }],
    }).get("shop")!;
    const row = p.rows.find((r) => r.key === "held")!;
    expect(row.ifPlacedLast!.fromH).toBeCloseTo(2.8);
    expect(row.ifPlacedLast!.toH).toBeCloseTo(5.6);
  });

  it("reads the share of each window's live Do-hours that went to todos filed after it began", () => {
    const old = at(-24 * 30);
    const stretches = [
      // An old todo's Do, live from 10 to 9 hours ago.
      { filedAt: old, from: at(-10), to: at(-9) },
      // A todo filed 5½ hours ago, its Do live from 5 to 4 hours ago.
      { filedAt: at(-5.5), from: at(-5), to: at(-4) },
    ];
    const r = reserveFrom(stretches, NOW, [1, 2]);
    // An hour's windows: each stretch fills one, and B's began after it was filed.
    expect(r[0]).toEqual({ h: 1, share: 0 });
    // Two hours': A in two windows, B in two, one of which began before B was filed.
    expect(r[1].h).toBe(2);
    expect(r[1].share).toBeCloseTo(1 / 4);
    // Nothing live, nothing kept back.
    expect(reserveFrom([], NOW)).toEqual([]);
  });

  it("runs a cell at the slots its Dos filled over the 14 days, rounded down, at least 1, at most its count (AFK-3122)", () => {
    const day = 24;
    // A record that used 3 of its 8 slots, the 14 days through, schedules at 3.
    const three = Array.from({ length: 3 }, () => ({ filedAt: at(-24 * 30), from: at(-14 * day), to: at(0) }));
    expect(liveHoursFrom(three, NOW)).toBeCloseTo(3 * 14 * day);
    expect(usedSlots(8, liveHoursFrom(three, NOW))).toBe(3);
    // A stretch before the 14 days counts only inside them.
    expect(liveHoursFrom([{ filedAt: at(-24 * 30), from: at(-20 * day), to: at(-13 * day) }], NOW)).toBeCloseTo(day);
    // An empty record schedules at the count, and no count stays none.
    expect(usedSlots(8, 0)).toBe(8);
    expect(usedSlots(null, 500)).toBeNull();
    // 3.5 runs as 3; 0.4 still runs 1; more than the count runs the count.
    expect(usedSlots(8, 3.5 * 14 * day)).toBe(3);
    expect(usedSlots(8, 0.4 * 14 * day)).toBe(1);
    expect(usedSlots(2, 3 * 14 * day)).toBe(2);
    expect(usedSlots(0, 3 * 14 * day)).toBe(0);
    // At 3 of 8, the fourth of six todos waits for a slot.
    const p = projectCell({ now: NOW, slots: usedSlots(8, liveHoursFrom(three, NOW)), products: [shop(six)] }).get("shop")!;
    expect(["A1", "A2", "A3"].map((r) => p.todos[r].startH)).toEqual([0, 0, 0]);
    expect(p.todos.A4.startH).toBeCloseTo(1.4);
  });

  it("reads a cell's live Do-hours beside its reserve, in the same read (AFK-3122)", async () => {
    let reads = 0;
    const store = {
      liveStretches: async () => {
        reads++;
        return [{ filedAt: at(-1.5), from: at(-1), to: at(0) }];
      },
    };
    const now = Date.parse(NOW);
    invalidateProjection();
    const u = await cellUse(store, "cell", ["shop"], now);
    expect(u.liveHours).toBeCloseTo(1);
    expect(u.reserve.find((x) => x.h === 2)?.share).toBe(1);
    expect(await cellReserve(store, "cell", ["shop"], now)).toEqual(u.reserve);
    expect(reads).toBe(1);
  });

  it("reads a cell's reserve from every product it serves, at most hourly", async () => {
    const seen: string[][] = [];
    const store = {
      liveStretches: async (ids: readonly string[]) => {
        seen.push([...ids]);
        return [{ filedAt: at(-1.5), from: at(-1), to: at(0) }];
      },
    };
    const now = Date.parse(NOW);
    const a = await cellReserve(store, "cell", ["shop", "bar"], now);
    // Its one Do was live in the last hour, on a todo filed after the last 2-hour window began and before the last 1-hour one.
    expect(a.find((x) => x.h === 1)?.share).toBe(0);
    expect(a.find((x) => x.h === 2)?.share).toBe(1);
    await cellReserve(store, "cell", ["bar", "shop"], now + 30 * 60_000);
    expect(seen).toEqual([["shop", "bar"]]);
    await cellReserve(store, "cell", ["shop", "bar"], now + 2 * H);
    expect(seen).toHaveLength(2);
  });
});

/* AFK-4084: a reading kept while its refresh runs or fails, for a bounded time. */
describe("a kept reading past its keep", () => {
  const t = Date.parse(NOW);
  const stretch = [{ filedAt: at(-1.5), from: at(-1), to: at(0) }];
  /** A cell's store whose reads succeed, hang or fail as `next` says, counted. */
  const aStore = () => {
    const s = {
      reads: 0,
      next: "ok" as "ok" | "fail" | "hang",
      liveStretches: async () => {
        s.reads++;
        if (s.next === "fail") throw new Error("canceling statement due to statement timeout");
        if (s.next === "hang") return await new Promise<never>(() => {});
        return stretch;
      },
    };
    return s;
  };

  it("answers the last good reading at once while one refresh runs behind it", async () => {
    invalidateProjection();
    const store = aStore();
    const good = await cellUse(store, "cell", ["shop"], t);
    store.next = "hang";
    // Past its hour: answered at once, and one refresh started for every caller.
    expect(await cellUse(store, "cell", ["shop"], t + H + 1)).toEqual(good);
    expect(await cellUse(store, "cell", ["shop"], t + H + 2)).toEqual(good);
    expect(store.reads).toBe(2);
  });

  it("keeps the good reading while its refreshes fail, for an hour past its keep, then lets the failure through", async () => {
    invalidateProjection();
    const store = aStore();
    const good = await cellUse(store, "cell", ["shop"], t);
    store.next = "fail";
    expect(await cellUse(store, "cell", ["shop"], t + H + 1)).toEqual(good);
    // Let the refresh fail, then a minute on: still the good reading, and one more refresh.
    await new Promise((r) => setTimeout(r, 0));
    expect(await cellUse(store, "cell", ["shop"], t + H + 2 * 60_000)).toEqual(good);
    expect(store.reads).toBe(3);
    // Two hours from its read, the failure reaches the caller.
    await new Promise((r) => setTimeout(r, 0));
    await expect(cellUse(store, "cell", ["shop"], t + 2 * H + 3 * 60_000)).rejects.toThrow(/statement timeout/);
  });

  it("answers a failure for a minute with nothing good kept, then reads again", async () => {
    invalidateProjection();
    const store = aStore();
    store.next = "fail";
    await expect(cellUse(store, "cell", ["shop"], t)).rejects.toThrow(/statement timeout/);
    await expect(cellUse(store, "cell", ["shop"], t + 30_000)).rejects.toThrow(/statement timeout/);
    expect(store.reads).toBe(1);
    store.next = "ok";
    expect((await cellUse(store, "cell", ["shop"], t + 61_000)).liveHours).toBeCloseTo(1);
    expect(store.reads).toBe(2);
  });

  it("keeps the projection's averages the same way", async () => {
    invalidateProjection();
    let reads = 0;
    let fail = false;
    const store = {
      projectionRecords: async (ids: readonly string[]) => {
        reads++;
        if (fail) throw new Error("canceling statement due to statement timeout");
        return new Map(ids.map((id) => [id, { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] }]));
      },
    };
    const good = await projectionAverages(store, "a", t);
    fail = true;
    expect(await projectionAverages(store, "a", t + H + 1)).toEqual(good);
    await new Promise((r) => setTimeout(r, 0));
    expect(await projectionAverages(store, "a", t + H + 30_000)).toEqual(good);
    expect(reads).toBe(2);
    await expect(projectionAverages(store, "a", t + 2 * H + 1)).rejects.toThrow(/statement timeout/);
    expect(reads).toBe(3);
  });
});

describe("landing through each repo's lander (AFK-2471)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  // A 1.4-hour slot time, 0.2 of it the wake after landing; one lander, half an hour a landing, a tenth of an hour's restart.
  const LANDS = {
    ...AVERAGES,
    inEpic: { ...AVERAGES.inEpic, runHours: 1.4, wakeHours: 0.2 },
    landers: [{ repo: "app", perTodo: 1, landingHours: 0.5, restartHours: 0.1 }],
    usdPerTodo: 12,
  };
  const shop = (refs: string[], more: Partial<CellProduct> = {}): CellProduct => ({
    productId: "shop",
    clientId: "acme",
    rows: [{ key: "row", placed: true, todos: refs.map((r) => todo(r)) }],
    open: new Set(refs),
    pace: { perDay: null },
    averages: LANDS,
    ...more,
  });
  const landing = (ref: string, state: "queued" | "running" | "landed", more: object = {}) => ({
    productId: "shop",
    repo: "app",
    ref,
    state,
    startedAt: null,
    pushed: false,
    ...more,
  });

  it("queues two todos that end together on one lander, the second landing after the first", () => {
    const p = projectCell({ now: NOW, slots: 2, products: [shop(["A", "B"])] }).get("shop")!;
    // Each runs its slot time less its wake, 1.2 hours, then lands: A from 1.2 to 1.7, B behind it to 2.2.
    expect(p.todos.A.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.2) },
      { kind: "landing", fromH: expect.closeTo(1.2), toH: expect.closeTo(1.8) },
      { kind: "work", fromH: expect.closeTo(1.8), toH: expect.closeTo(2.0) },
    ]);
    expect(p.todos.B.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.2) },
      { kind: "landing", fromH: expect.closeTo(1.2), toH: expect.closeTo(2.3) },
      { kind: "work", fromH: expect.closeTo(2.3), toH: expect.closeTo(2.5) },
    ]);
    expect(p.todos.B.endH).toBeCloseTo(2.5);
    expect(p.runOutH).toBeCloseTo(2.5);
  });

  it("puts a Do asleep on its landing at its place in the repo's queue, behind landings of work it doesn't schedule", () => {
    const p = projectCell({
      now: NOW,
      slots: 2,
      products: [
        shop(["Z", "N"], {
          rows: [{ key: "row", placed: true, todos: [todo("Z", { startedAt: at(-2), underWay: "resting" }), todo("N")] }],
        }),
      ],
      // X has run a quarter of an hour of its half, Y waits, and Z is third.
      landings: [landing("X", "running", { startedAt: at(-0.25) }), landing("Y", "queued"), landing("Z", "queued")],
    }).get("shop")!;
    expect(p.todos.Z.startH).toBe(0);
    expect(p.todos.Z.underWay).toBe(true);
    expect(p.todos.Z.spans).toEqual([
      { kind: "landing", fromH: 0, toH: expect.closeTo(1.35) },
      { kind: "work", fromH: expect.closeTo(1.35), toH: expect.closeTo(1.55) },
    ]);
    // New work lands behind it: its run ends at 1.2, while Z holds the lander to 1.25.
    expect(p.todos.N.spans[1]).toEqual({ kind: "landing", fromH: expect.closeTo(1.2), toH: expect.closeTo(1.85) });
    // A running landing has at least a minute left, however long it has run.
    const late = projectCell({
      now: NOW,
      slots: 1,
      products: [shop(["Z"], { rows: [{ key: "row", placed: true, todos: [todo("Z", { startedAt: at(-2), underWay: "resting" })] }] })],
      landings: [landing("Z", "running", { startedAt: at(-3) })],
    }).get("shop")!;
    expect(late.todos.Z.spans[0].toH).toBeCloseTo(1 / 60 + 0.1);
  });

  it("lands nothing more for a todo that has landed since its Do started, which runs half its wake", () => {
    const p = projectCell({
      now: NOW,
      slots: 1,
      products: [shop(["L"], { rows: [{ key: "row", placed: true, todos: [todo("L", { startedAt: at(-1), underWay: "running" })] }] })],
      landings: [landing("L", "landed")],
    }).get("shop")!;
    expect(p.todos.L.spans).toEqual([{ kind: "work", fromH: 0, toH: expect.closeTo(0.1) }]);
    // A Do live now that hasn't landed runs half its run, then lands, restarts and wakes whole.
    const live = projectCell({
      now: NOW,
      slots: 1,
      products: [shop(["L"], { rows: [{ key: "row", placed: true, todos: [todo("L", { startedAt: at(-1), underWay: "running" })] }] })],
    }).get("shop")!;
    expect(live.todos.L.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(0.6) },
      { kind: "landing", fromH: expect.closeTo(0.6), toH: expect.closeTo(1.2) },
      { kind: "work", fromH: expect.closeTo(1.2), toH: expect.closeTo(1.4) },
    ]);
  });

  it("leaves the lander's queue unstretched by the reserve, which stretches only the slots' time (AFK-3122)", () => {
    const reserve = [
      { h: 1, share: 0.5 },
      { h: 168, share: 0.5 },
    ];
    const p = projectCell({ now: NOW, slots: 1, products: [shop(["A", "B"])], reserve }).get("shop")!;
    // A's 1.2-hour run takes 2.4 at half a slot's time; its half-hour landing and tenth of an hour's restart take their own; its wake 0.4.
    expect(p.todos.A.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(2.4) },
      { kind: "landing", fromH: expect.closeTo(2.4), toH: expect.closeTo(3.0) },
      { kind: "work", fromH: expect.closeTo(4.8), toH: expect.closeTo(5.2) },
    ]);
    // B, behind it in the one slot, lands at its own half hour after its run: the queue is empty by then.
    expect(p.todos.B.spans[1]).toEqual({ kind: "landing", fromH: expect.closeTo(4.8), toH: expect.closeTo(5.4) });
  });

  it("wakes a landed Do into a free slot ahead of new work, and waits for one in a full cell", () => {
    const p = projectCell({ now: NOW, slots: 1, products: [shop(["A", "B", "C"])] }).get("shop")!;
    // A lands from 1.2 and restarts by 1.8, while B holds the one slot to 2.4.
    expect(p.todos.B.startH).toBeCloseTo(1.2);
    expect(p.todos.A.spans[2]).toEqual({ kind: "work", fromH: expect.closeTo(2.4), toH: expect.closeTo(2.6) });
    // A's wake goes before C starts.
    expect(p.todos.C.startH).toBeCloseTo(2.6);
    expect(p.todos.A.endH).toBeCloseTo(2.6);
  });

  it("draws a row's bar with its landings as work, and its waits on you as nothing running (AFK-3147)", () => {
    const you = { ...LANDS, inEpic: { ...LANDS.inEpic, waitsPerTodo: 1 }, inboxHours: { ...LANDS.inboxHours, question: 0.3 } };
    const p = projectCell({ now: NOW, slots: 2, products: [shop(["A", "B"], { averages: you })] }).get("shop")!;
    // A waits on you from 2.0 to 2.3 while B is still landing, which is work, as B's wake is.
    expect(p.rows[0].segments).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(2.5) },
      { kind: "idle", fromH: expect.closeTo(2.5), toH: expect.closeTo(2.8) },
    ]);
    // The schedule's own stretches keep the landing and the waits, which every date counts.
    expect(p.todos.A.spans.map((x) => x.kind)).toEqual(["work", "landing", "work", "you"]);
  });

  it("names the lander's limit, the lowest of its repos', where it is below the cell's", () => {
    // Half an hour a todo on its lander: 48 todos a day at $12 is $576, below five slots' $1,337.
    expect(landerLimit(LANDS)).toEqual({ repo: "app", minutes: 30, usdPerDay: expect.closeTo(576) });
    expect(fullCellUsdPerDay(5, [{ inEpic: true }], LANDS)).toBeGreaterThan(576);
    const two = { ...LANDS, landers: [...LANDS.landers, { repo: "deploy", perTodo: 0.1, landingHours: 0.05, restartHours: 0 }] };
    expect(landerLimit(two)?.repo).toBe("app");
    // Two landings a todo of 0.4 hours each, 0.8 a todo there: $360 a day.
    const slow = { ...two, landers: [...two.landers, { repo: "web", perTodo: 2, landingHours: 0.4, restartHours: 0 }] };
    expect(landerLimit(slow)).toEqual({ repo: "web", minutes: 24, usdPerDay: expect.closeTo(360) });
    expect(landerLimit(AVERAGES)).toBeNull();
  });

  it("schedules a product with no landing record exactly as before, whatever is landing now", () => {
    const none = shop(["A", "B", "C"], { averages: AVERAGES });
    const before = projectCell({ now: NOW, slots: 2, products: [none] }).get("shop")!;
    const after = projectCell({ now: NOW, slots: 2, products: [none], landings: [landing("A", "queued"), landing("B", "landed")] }).get("shop")!;
    expect(after).toEqual(before);
    expect(before.todos.A.spans).toEqual([{ kind: "work", fromH: 0, toH: expect.closeTo(1.4) }]);
    expect(before.todos.C.startH).toBeCloseTo(1.4);
  });
});

describe("rests in a todo's life (AFK-3145)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  // As the lander's fixture: a 1.4-hour slot time, 0.2 of it the wake; half an hour a landing, a tenth of an hour's restart.
  const LANDS = {
    ...AVERAGES,
    inEpic: { ...AVERAGES.inEpic, runHours: 1.4, wakeHours: 0.2 },
    landers: [{ repo: "app", perTodo: 1, landingHours: 0.5, restartHours: 0.1 }],
    usdPerTodo: 12,
  };
  const RESTS = { ...LANDS, inEpic: { ...LANDS.inEpic, restsHours: 3 } };
  const shop = (todos: ReturnType<typeof todo>[], averages: CellProduct["averages"]): CellProduct => ({
    productId: "shop",
    clientId: "acme",
    rows: [{ key: "row", placed: true, todos }],
    open: new Set(todos.map((t) => t.ref)),
    pace: { perDay: null },
    averages,
  });

  it("rests a todo between its landing and its wake, holding no slot: its dependent starts later, and so do no other starts", () => {
    const todos = [todo("A"), todo("B"), todo("C", { needs: ["A"] })];
    const before = projectCell({ now: NOW, slots: 1, products: [shop(todos, LANDS)] }).get("shop")!;
    const after = projectCell({ now: NOW, slots: 1, products: [shop(todos, RESTS)] }).get("shop")!;
    // A runs to 1.2 and lands by 1.8; B takes the slot at 1.2 either way, since the rest holds none.
    expect(before.todos.B.startH).toBeCloseTo(1.2);
    expect(after.todos.B.startH).toBeCloseTo(1.2);
    // A's wake waits for B's slot at 2.4 without a rest; with one, it is due at 4.8, after its three hours.
    expect(after.todos.A.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.2) },
      { kind: "landing", fromH: expect.closeTo(1.2), toH: expect.closeTo(1.8) },
      { kind: "work", fromH: expect.closeTo(4.8), toH: expect.closeTo(5.0) },
    ]);
    // C needs A done: at 2.6 without the rest, at 5.0 with it.
    expect(before.todos.C.startH).toBeCloseTo(2.6);
    expect(after.todos.C.startH).toBeCloseTo(5.0);
    expect(Object.keys(after.todos).sort()).toEqual(Object.keys(before.todos).sort());
    expect(after.horizons).toEqual(before.horizons);
    // The rest is drawn as nothing running in A's row, and its end moves.
    expect(after.runOutH).toBeGreaterThan(before.runOutH!);
  });

  it("rests a Do under way after the landing it has ahead, and none after one it has made", () => {
    const live = [todo("L", { startedAt: at(-1), underWay: "running" })];
    const p = projectCell({ now: NOW, slots: 1, products: [shop(live, RESTS)] }).get("shop")!;
    expect(p.todos.L.spans[2]).toEqual({ kind: "work", fromH: expect.closeTo(4.2), toH: expect.closeTo(4.4) });
    const landed = projectCell({
      now: NOW,
      slots: 1,
      products: [shop(live, RESTS)],
      landings: [{ productId: "shop", repo: "app", ref: "L", state: "landed", startedAt: null, pushed: true }],
    }).get("shop")!;
    expect(landed.todos.L.spans).toEqual([{ kind: "work", fromH: 0, toH: expect.closeTo(0.1) }]);
  });

  it("rests a landed todo its class's rest after landing, not the rests its Dos took before landing (AFK-11673)", () => {
    const after = { ...RESTS, inEpic: { ...RESTS.inEpic, restsAfterLandingHours: 0.5 } };
    const p = projectCell({ now: NOW, slots: 1, products: [shop([todo("A"), todo("C", { needs: ["A"] })], after)] }).get("shop")!;
    // Landed and restarted by 1.8, then half an hour's rest rather than the class's 3 before its 0.2-hour wake.
    expect(p.todos.A.spans).toEqual([
      { kind: "work", fromH: 0, toH: expect.closeTo(1.2) },
      { kind: "landing", fromH: expect.closeTo(1.2), toH: expect.closeTo(1.8) },
      { kind: "work", fromH: expect.closeTo(2.3), toH: expect.closeTo(2.5) },
    ]);
    expect(p.todos.C.startH).toBeCloseTo(2.5);
    // A landing under way rests the same half hour.
    const landing = projectCell({
      now: NOW,
      slots: 1,
      products: [shop([todo("L", { startedAt: at(-1), underWay: "resting" })], after)],
      landings: [{ productId: "shop", repo: "app", ref: "L", state: "queued", startedAt: null, pushed: false }],
    }).get("shop")!;
    const wake = landing.todos.L.spans.find((x) => x.kind === "work")!;
    expect(wake.fromH - landing.todos.L.spans.find((x) => x.kind === "landing")!.toH).toBeCloseTo(0.5);
  });

  it("rests a todo after its run where its product lands nothing", () => {
    const none = { ...AVERAGES, inEpic: { ...AVERAGES.inEpic, restsHours: 2, restsAfterLandingHours: 0.5 } };
    const p = projectCell({ now: NOW, slots: null, products: [shop([todo("A"), todo("C", { needs: ["A"] })], none)] }).get("shop")!;
    expect(p.todos.A.spans).toEqual([{ kind: "work", fromH: 0, toH: expect.closeTo(1.4) }]);
    expect(p.todos.A.endH).toBeCloseTo(3.4);
    expect(p.todos.C.startH).toBeCloseTo(3.4);
  });

  it("clears a Do resting on a recorded delivery after what its slower landings took past what it has waited", () => {
    // The target's landings reached it after 1, 2, 10, 20 and 30 hours; the median rest is 0.1.
    const arrivals = { ...LANDS, arrivals: { "delivery hub app": [1, 2, 10, 20, 30] } };
    const resting = (since: string | null) =>
      projectCell({
        now: NOW,
        slots: 1,
        products: [shop([todo("R", { startedAt: at(-50), underWay: "resting", waitsOn: { place: "delivery hub app", since } })], arrivals)],
      }).get("shop")!.todos.R.spans[0].fromH;
    // Waited 4 hours: the 10, 20 and 30 were slower, with 6, 16 and 26 left, so 16.
    expect(resting(at(-4))).toBeCloseTo(16);
    // Waited 12, past the median of 10: the 20 and 30 have 8 and 18 left, so 13.
    expect(resting(at(-12))).toBeCloseTo(13);
    // Not known since when: the median, 10.
    expect(resting(null)).toBeCloseTo(10);
    // Past every landing it has, or a place with no record: the median rest.
    expect(resting(at(-40))).toBeCloseTo(0.1);
    const unknown = projectCell({
      now: NOW,
      slots: 1,
      products: [shop([todo("R", { startedAt: at(-50), underWay: "resting", waitsOn: { place: "install", since: null } })], arrivals)],
    }).get("shop")!;
    expect(unknown.todos.R.spans[0].fromH).toBeCloseTo(0.1);
  });
});

describe("a todo's own forecast (AFK-3166)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  // As the rests' fixture: a 1.2-hour run, half an hour's landing, a tenth of an hour's restart, a 0.2-hour wake.
  const LANDS = {
    ...AVERAGES,
    inEpic: { ...AVERAGES.inEpic, runHours: 1.4, wakeHours: 0.2 },
    landers: [{ repo: "app", perTodo: 1, landingHours: 0.5, restartHours: 0.1 }],
    usdPerTodo: 12,
    // The hub took 1, 2, 10, 20 and 30 hours to carry a landing: a median of 10.
    arrivals: { "delivery hub app": [1, 2, 10, 20, 30] },
  };
  const RESTS = { ...LANDS, inEpic: { ...LANDS.inEpic, restsHours: 3 } };
  const forecast = (more: object) => ({ anchor: null, windowHours: null, event: null, provesAfter: [], ...more });
  const shop = (todos: ReturnType<typeof todo>[], averages: CellProduct["averages"], more: Partial<CellProduct> = {}): CellProduct => ({
    productId: "shop",
    clientId: "acme",
    rows: [{ key: "row", placed: true, todos }],
    open: new Set(todos.map((t) => t.ref)),
    pace: { perDay: null },
    averages,
    ...more,
  });
  const run = (todos: ReturnType<typeof todo>[], averages: CellProduct["averages"] = RESTS, more: Partial<CellProduct> = {}) =>
    projectCell({ now: NOW, slots: 1, products: [shop(todos, averages, more)] }).get("shop")!;
  const wakeOf = (p: ReturnType<typeof run>, ref: string) => p.todos[ref].spans.filter((x) => x.kind === "work")[1];

  it("waits out its anchor's median arrival and its window in place of the class rest, and moves no start", () => {
    const plain = run([todo("A"), todo("B"), todo("C", { needs: ["A"] })]);
    const p = run([todo("A", { forecast: forecast({ anchor: "delivery hub", windowHours: 24 }) }), todo("B"), todo("C", { needs: ["A"] })]);
    // Landed and restarted by 1.8; the hub's 10 hours and the 24-hour window, not the class's 3.
    expect(wakeOf(plain, "A")).toEqual({ kind: "work", fromH: expect.closeTo(4.8), toH: expect.closeTo(5.0) });
    expect(wakeOf(p, "A")).toEqual({ kind: "work", fromH: expect.closeTo(35.8), toH: expect.closeTo(36.0) });
    expect(p.todos.C.startH).toBeCloseTo(36.0);
    // Starts don't move: A and B start where they did.
    expect([p.todos.A.startH, p.todos.B.startH]).toEqual([plain.todos.A.startH, plain.todos.B.startH]);
  });

  it("keeps the class rest where its anchor has no record, or its event no cadence", () => {
    const install = run([todo("A", { forecast: forecast({ anchor: "install", windowHours: 24 }) })]);
    expect(wakeOf(install, "A").fromH).toBeCloseTo(4.8);
    const deck = run([todo("A", { forecast: forecast({ event: "deck" }) })]);
    expect(wakeOf(deck, "A").fromH).toBeCloseTo(4.8);
  });

  it("waits for an event's next occurrence after the anchor's arrival, or after landing where it names none", () => {
    // The tech lead's sessions an hour ago and every 6 hours since: at 5, 11, 17.
    const events = { "tech-lead": { at: at(-1), everyHours: 6, slipHours: 0 } };
    const alone = run([todo("A", { forecast: forecast({ event: "tech-lead" }) })], RESTS, { events });
    expect(wakeOf(alone, "A").fromH).toBeCloseTo(5);
    const anchored = run([todo("A", { forecast: forecast({ anchor: "delivery hub", event: "tech-lead" }) })], RESTS, { events });
    // Landed by 1.8, at the hub by 11.8: the next session is at 17.
    expect(wakeOf(anchored, "A").fromH).toBeCloseTo(17);
  });

  it("holds its wake, not its start, until a todo it proves after has landed", () => {
    // A lands by 1.8; B starts at 1.2, runs to 2.4 and has landed at 2.9.
    const plain = run([todo("A"), todo("B")], LANDS);
    const held = run([todo("A", { forecast: forecast({ provesAfter: ["B"] }) }), todo("B")], LANDS);
    // Without the edge A wakes as B's run gives the slot back; with it, once B has landed.
    expect(wakeOf(plain, "A").fromH).toBeCloseTo(2.4);
    expect(wakeOf(held, "A").fromH).toBeCloseTo(2.9);
    expect(held.todos.B.startH).toBeCloseTo(plain.todos.B.startH);
    // A ref that isn't open holds nothing.
    const gone = run([todo("A", { forecast: forecast({ provesAfter: ["OLD-1"] }) }), todo("B")], LANDS);
    expect(wakeOf(gone, "A").fromH).toBeCloseTo(2.4);
  });

  it("names the next occurrence of an event at or after a moment, slipped", () => {
    const timing = { at: at(0), everyHours: 6, slipHours: 1 };
    expect(nextOccurrence(timing, Date.parse(at(1)))).toBe(Date.parse(at(1)));
    expect(nextOccurrence(timing, Date.parse(at(1.5)))).toBe(Date.parse(at(7)));
    expect(nextOccurrence(timing, Date.parse(at(-20)))).toBe(Date.parse(at(-17)));
    expect(nextOccurrence({ ...timing, everyHours: 0 }, Date.parse(at(1)))).toBeNull();
  });

  it("counts its anchor from the later of its own landing and its refs'", () => {
    const p = run([todo("A", { forecast: forecast({ anchor: "delivery hub", windowHours: 2, provesAfter: ["B"] }) }), todo("B")], LANDS);
    // B has landed at 2.9: the hub's 10 hours and the 2-hour window after that.
    expect(wakeOf(p, "A").fromH).toBeCloseTo(14.9);
  });

  it("wakes a Do resting through its window once, at its rest's end, landed or not (AFK-4135)", () => {
    const window = { forecast: forecast({ anchor: "delivery hub", windowHours: 168 }) };
    const p = run([todo("A", { ...window, startedAt: at(-2), underWay: "resting", restUntil: at(96) }), todo("C", { needs: ["A"] })]);
    // Revived at 96, half its run to 96.6, landed and restarted by 97.2, its class's 3 hours: not the hub's 10 and the 168 again.
    const work = p.todos.A.spans.filter((x) => x.kind === "work");
    expect(work.map((x) => x.fromH)).toEqual([expect.closeTo(96), expect.closeTo(100.2)]);
    expect(p.todos.A.endH).toBeCloseTo(100.4);
    expect(p.todos.C.startH).toBeCloseTo(100.4);
    // A recorded wait is a rest of its own too; and where its product lands nothing, it is done once it has run.
    const waits = run([todo("A", { ...window, startedAt: at(-50), underWay: "resting", waitsOn: { place: "delivery hub app", since: at(-4) } })]);
    expect(waits.todos.A.spans.filter((x) => x.kind === "work").map((x) => x.fromH)).toEqual([expect.closeTo(16), expect.closeTo(20.2)]);
    const none = run([todo("A", { ...window, startedAt: at(-2), underWay: "resting", restUntil: at(96) })], AVERAGES);
    expect(none.todos.A.endH).toBeLessThan(98);
  });

  it("still waits its forecast after a running Do lands where it has no rest of its own (AFK-4135)", () => {
    const p = run([todo("A", { forecast: forecast({ anchor: "delivery hub", windowHours: 24 }), startedAt: at(-1), underWay: "running" })]);
    // Half its run to 0.6, landed and restarted by 1.2, then the hub's 10 hours and the 24-hour window.
    expect(wakeOf(p, "A")).toEqual({ kind: "work", fromH: expect.closeTo(35.2), toH: expect.closeTo(35.4) });
  });

  it("waits out its window after its run where its product lands nothing", () => {
    const p = run([todo("A", { forecast: forecast({ windowHours: 5 }) }), todo("C", { needs: ["A"] })], AVERAGES);
    expect(p.todos.A.spans).toEqual([{ kind: "work", fromH: 0, toH: expect.closeTo(1.4) }]);
    expect(p.todos.A.endH).toBeCloseTo(6.4);
    expect(p.todos.C.startH).toBeCloseTo(6.4);
  });

  it("works out each anchor's arrivals once a computation, however many Dos wake on it (AFK-7200)", () => {
    // Twenty Dos anchored on the hub, each asked of at every moment it wakes: the place's hours are read once.
    let reads = 0;
    const hours = [1, 2, 10, 20, 30];
    const arrivals = Object.defineProperty({}, "delivery hub app", { enumerable: true, get: () => (reads++, hours) });
    const todos = Array.from({ length: 20 }, (_, i) => todo(`A${i}`, { forecast: forecast({ anchor: "delivery hub", windowHours: 24 }) }));
    const counted = run(todos, { ...RESTS, arrivals });
    expect(reads).toBe(1);
    // The same schedule as from a plain record.
    expect(counted).toEqual(run(todos, { ...RESTS, arrivals: { "delivery hub app": hours } }));
  });
});

describe("a thin record (AFK-3407)", () => {
  it("still dates every row, sized or not", () => {
    const done = [{ ref: "D1", inEpic: true, size: "M" as const, startedAt: at(-10), closedAt: at(-8), doUsd: 6, runH: 0.5, wakeH: null, restH: 0 }];
    const averages = averagesFrom({ done, inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] }, NOW);
    const sizes = ["S", "M", "L", "XL", null] as const;
    const rows: ProjectedRow[] = [
      { key: "epic", placed: true, todos: sizes.map((size, i) => ({ ref: `E${i}`, inEpic: true, size })) },
      { key: "loose", placed: true, todos: sizes.map((size, i) => ({ ref: `O${i}`, inEpic: false, size })) },
    ];
    const p = project(input(rows, { averages, slots: 2 }));
    for (const ref of rows.flatMap((r) => r.todos.map((t) => t.ref))) expect(Number.isFinite(p.todos[ref]?.endH)).toBe(true);
    for (const r of p.rows) expect(r.segments.length).toBeGreaterThan(0);
    // One Do that ran is the whole record: every size runs its half hour.
    expect(p.todos.E0.endH - p.todos.E0.startH).toBeCloseTo(0.5);
  });
});

describe("averagesFrom", () => {
  const TO = NOW;
  const record = (r: Partial<ProjectionRecord>): ProjectionRecord => ({
    done: [],
    inboxWaits: [],
    filerAnswers: [],
    askStays: [],
    wakes: [],
    ...r,
  });

  it("averages a Do's elapsed and running time, its Inbox waits and its spend, and the filer's answers over every done todo", () => {
    const a = averagesFrom(
      record({
        done: [
          { ref: "E1", inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 20, runH: 2, wakeH: null },
          { ref: "E2", inEpic: true, startedAt: at(-10), closedAt: at(-8), doUsd: 4, runH: 1, wakeH: null },
          // Closed without a Do: counted for its filer's answers, and the median count of waits, only.
          { ref: "E3", inEpic: true, startedAt: null, closedAt: at(-5), doUsd: 0, runH: 0, wakeH: null },
          { ref: "L1", inEpic: false, startedAt: at(-3), closedAt: at(-2), doUsd: 3, runH: 0.5, wakeH: null },
        ],
        inboxWaits: [
          { ref: "E1", kind: "question", arrivedAt: at(-28), goneAt: at(-25) },
          { ref: "E1", kind: "stuck", arrivedAt: at(-24), goneAt: at(-23) },
          { ref: "E2", kind: "question", arrivedAt: at(-9), goneAt: at(-8.5) },
          // Still there: it counts to `to`, and is no stay yet.
          { ref: "L1", kind: "question", arrivedAt: at(-1), goneAt: null },
        ],
        filerAnswers: [
          { ref: "E1", usd: 2 },
          { ref: "E1", usd: 4 },
          { ref: "E3", usd: 3 },
        ],
        askStays: [
          { arrivedAt: at(-20), goneAt: at(-10) },
          { arrivedAt: at(-6), goneAt: at(-4) },
          { arrivedAt: at(-6), goneAt: at(-5) },
        ],
        wakes: [0.5, 0.1, 0.2],
      }),
      TO,
    );
    // E1 put two in, E2 one, E3 none: the median todo in an epic put one in.
    // None of them landed, so each class keeps the first guess's wake (AFK-2471).
    expect(a.inEpic).toEqual({ hours: 6, youHours: 2.25, runHours: 1.5, wakeHours: FIRST_GUESS.inEpic.wakeHours, burnHours: 1.5, waitsPerTodo: 1, restsHours: 0, doUsd: 12, filerUsd: 3, usd: 15, n: 2 });
    expect(a.outside).toEqual({ hours: 1, youHours: 1, runHours: 0.5, wakeHours: FIRST_GUESS.outside.wakeHours, burnHours: 0.5, waitsPerTodo: 1, restsHours: 0, doUsd: 3, filerUsd: 0, usd: 3, n: 1 });
    // Stays of 3, 1 and 0.5 hours; asks of 10, 2 and 1.
    expect(a.inboxHours).toEqual({ question: 1, ask: 2 });
    expect(a.restHours).toBe(0.2);
    expect(a.at).toBe(TO);
  });

  it("works a fixed board out to the answer its kept version names, so a change to it moves AVERAGES_KEPT_VERSION (AFK-5795)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const a = averagesFrom(
      record({
        done: [
          { ref: "E1", inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 20, runH: 2, wakeH: 0.3, restH: 1, restAfterH: 0.25 },
          { ref: "L1", inEpic: false, startedAt: at(-3), closedAt: at(-2), doUsd: 3, runH: 0.5, wakeH: null },
        ],
        inboxWaits: [{ ref: "E1", kind: "question", arrivedAt: at(-28), goneAt: at(-25) }],
        filerAnswers: [{ ref: "E1", usd: 2 }],
        askStays: [{ arrivedAt: at(-20), goneAt: at(-10) }],
        wakes: [0.5, 0.1],
      }),
      TO,
    );
    // A store row of one version is read as that version's answer by the next
    // release: where this hash moves, move AVERAGES_KEPT_VERSION with it.
    const hash = createHash("sha256").update(JSON.stringify(a)).digest("hex").slice(0, 16);
    expect({ version: AVERAGES_KEPT_VERSION, hash }).toEqual({ version: 2, hash: "f19c8d7a31fc11f0" });
  });

  it("runs a todo for its class's mean slot time, so a day's slots finish what the long Dos leave room for (AFK-4521)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const done = [0.5, 0.8, 0.9, 1, 9].map((runH, i) => ({ ref: `E${i}`, inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 10, runH, wakeH: null }));
    const a = averagesFrom(record({ done }), TO);
    // The median would read 0.9 hours (AFK-1760's rule), leaving out the slot the Do that ran nine held.
    expect(a.inEpic.runHours).toBeCloseTo(2.44);
    // What an hour of a slot costs is read over the same mean (AFK-1946).
    expect(a.inEpic.burnHours).toBe(a.inEpic.runHours);
    // Cost stays the mean, since what is left is a sum.
    expect(a.inEpic.doUsd).toBe(10);
  });

  it("classes a todo's time and Do cost by its size, and keeps the epic split for the filer's answers (AFK-3407)", () => {
    const done = [
      ...[0.2, 0.3, 0.4, 0.5, 0.6].map((runH, i) => ({ ref: `S${i}`, inEpic: i < 2, size: "S" as const, startedAt: at(-30), closedAt: at(-29), doUsd: 2, runH, wakeH: null, restH: 1 })),
      ...[2, 3, 4, 5, 6].map((runH, i) => ({ ref: `L${i}`, inEpic: i < 3, size: "L" as const, startedAt: at(-30), closedAt: at(-24), doUsd: 20, runH, wakeH: null, restH: 3 })),
      // Too few to stand on their own: an XL takes the whole record, as does an unsized todo.
      { ref: "X1", inEpic: true, size: "XL" as const, startedAt: at(-30), closedAt: at(-10), doUsd: 50, runH: 9, wakeH: null, restH: 0 },
      { ref: "U1", inEpic: false, size: null, startedAt: null, closedAt: at(-5), doUsd: 0, runH: 0, wakeH: null },
    ];
    const a = averagesFrom(record({ done, filerAnswers: [{ ref: "S0", usd: 6 }] }), TO);
    expect(a.bySize!.S).toMatchObject({ runHours: 0.4, doUsd: 2, hours: 1, restsHours: 1, n: 5 });
    expect(a.bySize!.L).toMatchObject({ runHours: 4, doUsd: 20, hours: 6, restsHours: 3, n: 5 });
    expect(a.whole!.runHours).toBeCloseTo(31 / 11);
    expect(a.whole!.n).toBe(11);
    expect(a.bySize!.XL).toBe(a.whole);
    expect(a.bySize!.M).toBe(a.whole);
    // The split still averages its own todos: the filer's $6 over the six in an epic.
    expect(a.inEpic.filerUsd).toBe(1);
    expect(a.outside.filerUsd).toBe(0);
  });

  it("gives a product with no record the first guess for each size", () => {
    const a = averagesFrom(record({}), TO);
    expect(a.bySize).toEqual(FIRST_GUESS.bySize);
    expect(a.whole).toEqual(FIRST_GUESS.whole);
    // A thin record without a Do that ran keeps the guesses; one Do that ran is the whole record for every size.
    const one = { ref: "A", inEpic: false, size: "M" as const, startedAt: at(-3), closedAt: at(-1), doUsd: 4, runH: 1, wakeH: null, restH: 0 };
    const b = averagesFrom(record({ done: [{ ...one, startedAt: null, runH: 0 }] }), TO);
    expect(b.bySize!.S).toMatchObject({ runHours: FIRST_GUESS.bySize!.S.runHours, doUsd: FIRST_GUESS.bySize!.S.doUsd });
    const c = averagesFrom(record({ done: [one] }), TO);
    expect(c.bySize!.S).toBe(c.whole);
    expect(c.whole).toMatchObject({ runHours: 1, doUsd: 4, n: 1 });
  });

  it("reads last week's rate from what the todos closed in the 7 days cost, filers' answers included (AFK-1184)", () => {
    const day = 86_400_000;
    const at = (ms: number) => new Date(Date.parse(TO) - ms).toISOString();
    const a = averagesFrom(
      record({
        done: [
          { ref: "A-1", inEpic: true, startedAt: at(2 * day), closedAt: at(day), doUsd: 10, runH: 1, wakeH: null },
          { ref: "A-2", inEpic: false, startedAt: at(3 * day), closedAt: at(2 * day), doUsd: 4, runH: 1, wakeH: null },
          // Closed eight days ago: outside the week.
          { ref: "A-3", inEpic: false, startedAt: at(9 * day), closedAt: at(8 * day), doUsd: 100, runH: 1, wakeH: null },
        ],
        filerAnswers: [{ ref: "A-1", usd: 7 }],
      }),
      TO,
    );
    expect(a.lastWeekUsdPerDay).toBeCloseTo((10 + 7 + 4) / 7);
  });

  it("reads the wake after landing as each class's median, its landers in hours, and what a todo done costs (AFK-2471)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const done = [
      { ref: "E1", inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 10, runH: 1, wakeH: 0.1 },
      { ref: "E2", inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 20, runH: 1, wakeH: 0.3 },
      { ref: "E3", inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 30, runH: 1, wakeH: null },
      { ref: "O1", inEpic: false, startedAt: at(-30), closedAt: at(-20), doUsd: 4, runH: 0.5, wakeH: null },
    ];
    const landers = [{ productId: "p", repo: "app", perTodo: 1.5, landingMs: 0.1 * H, restartMs: 0.05 * H }];
    const a = averagesFrom(record({ done, filerAnswers: [{ ref: "O1", usd: 4 }] }), TO, landers);
    // E3 never landed, so the median of 0.1 and 0.3; nothing outside an epic landed, which keeps the first guess.
    expect(a.inEpic.wakeHours).toBeCloseTo(0.2);
    expect(a.outside.wakeHours).toBe(FIRST_GUESS.outside.wakeHours);
    expect(a.landers).toEqual([{ repo: "app", perTodo: 1.5, landingHours: expect.closeTo(0.1), restartHours: expect.closeTo(0.05) }]);
    // $10, $20, $30 and $4 + $4 of answers, over four.
    expect(a.usdPerTodo).toBeCloseTo(17);
    expect(averagesFrom(record({}), TO).landers).toEqual([]);
  });

  it("reads each class's rests per todo as the mean, zeros included, and each place's arrivals sorted (AFK-3145)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const done = [0, 0, 1, 7].map((restH, i) => ({ ref: `E${i}`, inEpic: true, startedAt: at(-30), closedAt: at(-20), doUsd: 10, runH: 1, wakeH: null, restH }));
    const arrivals = [
      { target: "install", repo: "app", h: 3 },
      { target: "hub", repo: "app", h: 9 },
      { target: "install", repo: "app", h: 1 },
    ];
    const a = averagesFrom(record({ done, arrivals }), TO);
    // The mean, zeros included: 8 hours over four todos.
    expect(a.inEpic.restsHours).toBeCloseTo(2);
    expect(a.outside.restsHours).toBe(0);
    expect(a.arrivals).toEqual({ install: [1, 3], "delivery hub app": [9] });
  });

  it("reads each class's rests after landing over its todos that landed alone, and its whole rests where none landed (AFK-11673)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const row = (ref: string, inEpic: boolean, restH: number, restAfterH: number | null) => ({ ref, inEpic, startedAt: at(-30), closedAt: at(-20), doUsd: 10, runH: 1, wakeH: restAfterH === null ? null : 0.1, restH, restAfterH });
    // In an epic, E0 rested 9 hours before landing and none after, E1 1 of its 2 after, E2 never landed.
    const done = [row("E0", true, 9, 0), row("E1", true, 2, 1), row("E2", true, 4, null), row("O0", false, 3, null)];
    const a = averagesFrom(record({ done }), TO);
    // The mean over E0 and E1, zeros included, though every rest before close averages 5.
    expect(a.inEpic.restsHours).toBeCloseTo(5);
    expect(a.inEpic.restsAfterLandingHours).toBeCloseTo(0.5);
    // Nothing outside an epic landed: not said, so the schedule takes its whole rests.
    expect(a.outside.restsAfterLandingHours).toBeUndefined();
  });

  it("reads each event's last occurrence, median gap and median slip past when it was due (AFK-3166)", () => {
    const at = (h: number) => new Date(Date.parse(TO) + h * H).toISOString();
    const events = [
      { event: "tech-lead", at: at(-30), dueAt: null },
      { event: "tech-lead", at: at(-20), dueAt: null },
      { event: "tech-lead", at: at(-4), dueAt: null },
      { event: "deck", at: at(-100), dueAt: at(-102) },
      { event: "do", at: at(-1), dueAt: null },
    ];
    const a = averagesFrom(record({ events }), TO);
    // Gaps of 10 and 16: a median of 13.
    expect(a.events?.["tech-lead"]).toEqual({ lastAt: at(-4), gapHours: 13, slipHours: 0 });
    // One occurrence has no gap; the deck was two hours late.
    expect(a.events?.deck).toEqual({ lastAt: at(-100), gapHours: null, slipHours: 2 });
    expect(a.events?.do.gapHours).toBeNull();
  });

  it("falls back to afk's first measure where a product has no record", () => {
    const a = averagesFrom(record({}), TO);
    expect({ ...a, at: undefined }).toEqual({ ...FIRST_GUESS, at: undefined, lastWeekUsdPerDay: 0 });
  });
});

describe("projectionAverages", () => {
  it("reads the record at most hourly per product, until invalidated", async () => {
    let reads = 0;
    const store = {
      projectionRecords: async () => {
        reads++;
        return new Map();
      },
    };
    invalidateProjection();
    const t = Date.parse(NOW);
    await projectionAverages(store, "p", t);
    await projectionAverages(store, "p", t + 30 * 60_000);
    expect(reads).toBe(1);
    await projectionAverages(store, "p", t + 61 * 60_000);
    expect(reads).toBe(2);
    invalidateProjection("p");
    await projectionAverages(store, "p", t + 62 * 60_000);
    expect(reads).toBe(3);
  });

  it("reads every product not kept in one read, and the kept ones not at all (AFK-2801)", async () => {
    const asked: string[][] = [];
    const store = {
      projectionRecords: async (ids: readonly string[]) => {
        asked.push([...ids]);
        return new Map(ids.map((id) => [id, { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] }]));
      },
      landers: async (ids: readonly string[]) => {
        asked.push(ids.map((id) => `landers ${id}`));
        return new Map();
      },
    };
    invalidateProjection();
    const t = Date.parse(NOW);
    await projectionAverages(store, "a", t);
    const all = projectionAveragesOf(store, ["a", "b", "c"], t + 60_000);
    expect([...all.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(asked).toEqual([["a"], ["landers a"], ["b", "c"], ["landers b", "landers c"]]);
    // A product with nothing done reads afk's first measure.
    expect((await all.get("c")!).usdPerTodo).toBe(FIRST_GUESS.usdPerTodo);
  });
});

/* AFK-3144: the subscription pool in the schedule, as the meter guard holds the sweep. */
describe("projectCell with a subscription pool", () => {
  const t0 = Date.parse(NOW);
  const iso = (h: number) => new Date(t0 + h * H).toISOString();
  const account = (id: string): Account => ({
    id,
    name: id.toUpperCase(),
    provider: "subscription",
    tokenPath: `/tokens/${id}`,
    providerSettings: {},
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: iso(-1000),
  });
  // A subscription `ahead` points ahead of an even week resetting in `resetsIn` hours, whose pace is then a whole percent.
  const sub = (id: string, percent: number, resetsIn: number, stopAt: number | null = null): PoolMember => ({
    account: account(id),
    stopAt,
    week: { utilization: percent / 100, resetsAt: iso(resetsIn) },
    budget: null,
  });
  // Paces of 50%, 25% and 75% now (84, 126 and 42 hours to their resets), each 12 points ahead: the pool's mean is 12.
  const twelve = () => [sub("s1", 62, 84), sub("s2", 37, 126), sub("s3", 87, 42)];
  const pool = (members: PoolMember[], more: Partial<SchedulePool> = {}): SchedulePool => ({ id: "client:acme", name: "Acme", members, ...more });
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  const product = (rows: ProjectedRow[], more: Partial<CellProduct> = {}): CellProduct => ({
    productId: "p",
    clientId: "acme",
    clientName: "Acme",
    poolId: "client:acme",
    rows,
    open: new Set(rows.flatMap((r) => r.todos.map((t) => t.ref))),
    pace: { perDay: null },
    averages: AVERAGES,
    ...more,
  });
  const run = (members: PoolMember[], p: CellProduct, more: Partial<CellInput> = {}) =>
    projectCell({ now: NOW, slots: 3, products: [p], pools: [pool(members)], ...more }).get("p")!;
  const rows = () => [{ key: "a", placed: true, todos: [todo("A1"), todo("A2")] }];

  it("starts nothing new while the pool is more than 10 points ahead and no rate can be read, until its own spend reaches back an hour", () => {
    const p = run(twelve(), product(rows()));
    // With no rate now, the guard's fallback holds a mean lead of 12. An hour on, the schedule's own
    // spend is the rate: nothing runs, so 114 points of room last until s3's week resets.
    expect(p.todos.A1.startH).toBeCloseTo(1);
    expect(p.poolHold).toEqual({ kind: "meter", untilAt: iso(1), clause: "Acme's subscriptions are 12 points ahead of their weeks" });
    // With no pool, it starts at once and nothing holds it.
    const free = run(twelve(), product(rows(), { poolId: null }));
    expect(free.todos.A1.startH).toBe(0);
    expect(free.poolHold).toBeNull();
    // An installation that lets its pool run 15 points ahead (`meter_guard_points`, AFK-8998) holds nothing at 12.
    const looser = projectCell({ now: NOW, slots: 3, products: [product(rows())], pools: [{ ...pool(twelve()), guardPoints: 15 }] }).get("p")!;
    expect(looser.todos.A1.startH).toBe(0);
    expect(looser.poolHold).toBeNull();
  });

  // AFK-8265: the room rule, at the pool's rate now and then at what the schedule spends.
  it("starts nothing new while the room won't last at the rate until the next one is back, the rate now rolling off the window", () => {
    // 114 points of room, 84 past the reserve and the tail, and s3's week resets in 42 hours: a rate of 5 an hour holds.
    // It counts for the part of the window before the moment asked: at 1.75 hours, about 2.1 an hour, 83.9 points by s3's reset.
    const p = run(twelve(), product(rows()), { pools: [pool(twelve(), { rate: 5 })] });
    expect(p.todos.A1.startH).toBeCloseTo(1.75);
    expect(p.poolHold).toEqual({ kind: "meter", untilAt: iso(1.75), clause: "Acme's subscriptions would run low at the last 3 hours' rate before S3's week resets" });
    // At 1.5 points an hour the room lasts, and work starts at once.
    expect(run(twelve(), product(rows()), { pools: [pool(twelve(), { rate: 1.5 })] }).todos.A1.startH).toBe(0);
  });

  // AFK-11735: the Dos started lately count against the room as the guard counts them, fading over the rate's window.
  it("counts the sweep's recent starts and its own against the room until the rate's window shows them", () => {
    // At 1.5 points an hour the room lasts with 21 points to spare (84 past the reserve and the tail, 63 by s3's reset).
    const at = (starts: SchedulePool["starts"]) => run(twelve(), product(rows()), { pools: [pool(twelve(), { rate: 1.5, starts })] });
    // A start an hour ago at 45 points has 30 the rate doesn't show yet: it holds, until it fades.
    const recent = at({ spend: 45, ats: new Map([["S1", t0 - H]]) });
    expect(recent.todos.A1.startH).toBeGreaterThan(0);
    expect(recent.todos.A1.startH).toBeLessThan(2);
    expect(recent.poolHold?.kind).toBe("meter");
    // One the window has passed counts none.
    expect(at({ spend: 45, ats: new Map([["S1", t0 - 3 * H]]) }).todos.A1.startH).toBe(0);
    // The schedule's own start counts whole as it starts: at 25 points a start, A1 starts and A2 waits.
    const own = at({ spend: 25, ats: new Map() });
    expect(own.todos.A1.startH).toBe(0);
    expect(own.todos.A2.startH).toBeGreaterThan(0);
    // With no starts read, both start at once.
    expect(at(undefined).todos.A2.startH).toBe(0);
  });

  // AFK-10638: Claude resets in hand are room in the schedule's guard as in the sweep's, so work starts no later.
  it("counts resets in hand as room, starting work sooner and naming them while it still holds", () => {
    const withResets = (held: number) => twelve().map((m) => (m.account.id === "s3" ? { ...m, account: { ...m.account, resets: { held, until: "2099-12-10", recordedAt: null, usedAt: null } } } : m));
    const at = (members: PoolMember[]) => run(members, product(rows()), { pools: [pool(members, { rate: 5 })] });
    const none = at(twelve());
    expect(none.todos.A1.startH).toBeCloseTo(1.75);
    // One reset is 100 points more: 184 past the reserve and the tail against 210 by s3's reset, so it still holds, for less long.
    const one = at(withResets(1));
    expect(one.todos.A1.startH).toBeCloseTo(0.5);
    expect(one.poolHold).toEqual({ kind: "meter", untilAt: iso(0.5), clause: "Acme's subscriptions would run low at the last 3 hours' rate before S3's week resets, counting 1 reset in hand" });
    // Two last: work starts at once.
    expect(at(withResets(2)).todos.A1.startH).toBe(0);
  });

  it("lets work start where the next subscription back is near enough, though the rate is high", () => {
    // s1 is full and back in 2 hours: 76 points of room, 46 past the reserve and the tail, last at 20 an hour.
    const members = [sub("s1", 100, 2), sub("s2", 37, 126), sub("s3", 87, 42)];
    expect(run(members, product(rows()), { pools: [pool(members, { rate: 20 })] }).todos.A1.startH).toBe(0);
    // Back in 30 hours, they don't.
    const later = [sub("s1", 100, 30), sub("s2", 37, 126), sub("s3", 87, 42)];
    expect(run(later, product(rows()), { pools: [pool(later, { rate: 20 })] }).todos.A1.startH).toBeGreaterThan(1);
  });

  it("still revives a resting Do and starts an incident while the pool holds", () => {
    const p = run(
      twelve(),
      product([{ key: "a", placed: true, todos: [todo("A1"), todo("R1", { startedAt: iso(-1), underWay: "resting" })] }], {
        incidents: [todo("I1", { incident: true })],
        open: new Set(["A1", "R1", "I1"]),
      }),
      { pools: [pool(twelve(), { rate: 20 })] },
    );
    expect(p.todos.I1.startH).toBe(0);
    expect(p.todos.R1.startH).toBe(0);
    expect(p.todos.R1.spans[0].fromH).toBeCloseTo(AVERAGES.restHours);
    expect(p.todos.A1.startH).toBeGreaterThan(2.5);
  });

  it("starts one tier-1 upkeep todo of the client past the guard at a time", () => {
    const tierOne = ["U1", "U2"].map((ref) => ({ todoId: `id-${ref}`, ref, productId: "p", clientId: "acme", resting: false }));
    const p = run(
      twelve(),
      product(rows(), { upkeep: [todo("U1", { inEpic: false }), todo("U2", { inEpic: false })], open: new Set(["A1", "A2", "U1", "U2"]), order: ["U1", "U2", "A1", "A2"] }),
      { tierOne, pools: [pool(twelve(), { rate: 20 })] },
    );
    // U1 goes past at once; U2 only once U1 is done, 0.6 hours on; the rows wait for the weeks.
    expect(p.todos.U1.startH).toBe(0);
    expect(p.todos.U2.startH).toBeCloseTo(0.6);
    expect(p.todos.A1.startH).toBeGreaterThan(2.5);
    // A tier-1 todo of the client resting already holds the gate: neither goes past.
    const resting = run(twelve(), product(rows(), { upkeep: [todo("U1", { inEpic: false })], open: new Set(["A1", "A2", "U1"]) }), {
      pools: [pool(twelve(), { rate: 20 })],
      tierOne: [{ ...tierOne[0], resting: false }, { todoId: "id-U9", ref: "U9", productId: "p", clientId: "acme", resting: true }],
    });
    expect(resting.todos.U1.startH).toBeGreaterThan(2.5);
  });

  it("leaves a subscription at its ceiling out of the average", () => {
    // s1 is 15 points ahead and s2 and s3 9: a mean of 11, which holds.
    const over = [sub("s1", 65, 84), sub("s2", 34, 126), sub("s3", 84, 42)];
    expect(run(over, product(rows())).todos.A1.startH).toBeGreaterThan(0);
    // Stopped at 60%, s1 can spend no more of its week: only s2 and s3 are averaged, 9 points, and work starts.
    expect(run([{ ...over[0], stopAt: 60 }, ...over.slice(1)], product(rows())).todos.A1.startH).toBe(0);
  });

  it("holds every new start while no subscription is usable, until one comes back", () => {
    const members = [sub("s1", 100, 5), sub("s2", 100, 8)];
    const p = run(members, product(rows()));
    // s1's week resets at 5 hours and is usable at once, at 0% on the week rolled on, before its reading arrives.
    expect(p.todos.A1.startH).toBeCloseTo(5);
    expect(p.poolHold).toMatchObject({ kind: "account", untilAt: iso(5) });
  });

  // AFK-9701: a member its credential or provider holds comes back at no reset, so it names no moment to look again.
  it("ends at once with the pool held for good by members no clock brings back, and schedules a live member's as before", () => {
    const unreadable = { ...sub("s1", 10, 5), account: { ...account("s1"), credentialUnreadable: { at: iso(-1), why: "S1's token could not be read" } } };
    const stopped = { ...sub("s2", 10, 8), account: { ...account("s2"), providerStop: { at: iso(-1), reason: "suspended" } } };
    expect(runPool(pool([unreadable, stopped]), t0).events(0)).toEqual([]);
    const held = run([unreadable, stopped], product(rows()));
    expect(held.todos.A1?.startH ?? null).toBeNull();
    expect(held.poolHold).toMatchObject({ kind: "account", untilAt: null });
    // Beside a member at its week's end, the held ones change nothing: work starts once that week resets.
    const full = sub("s3", 100, 5);
    const beside = run([unreadable, stopped, full], product(rows()));
    expect(beside.todos).toEqual(run([full], product(rows())).todos);
    expect(beside.todos.A1.startH).toBeCloseTo(5);
    expect(beside.poolHold).toMatchObject({ kind: "account", untilAt: iso(5) });
    expect(runPool(pool([unreadable, stopped, full]), t0).events(0)).toEqual(runPool(pool([full]), t0).events(0));
  });

  // AFK-11829: a provider's stop whose words name when access comes back lifts then, so the pool's work starts at it.
  it("puts a provider stop's named time in the schedule, and starts the held pool's work there", () => {
    const words = `You have reached your specified workspace API usage limits. You will regain access on ${iso(30).slice(0, 10)} at ${iso(30).slice(11, 16)} UTC.`;
    const stopped = { ...sub("s1", 10, 200), account: { ...account("s1"), providerStop: { at: iso(-1), reason: words } } };
    expect(runPool(pool([stopped]), t0).events(0)).toContain(30);
    const held = run([stopped], product(rows()));
    expect(held.todos.A1.startH).toBeCloseTo(30);
    expect(held.poolHold).toMatchObject({ kind: "account", untilAt: iso(30) });
  });

  it("spends into the pool: the pick's subscription rises at its dollars a point, other cells' spend too", () => {
    // 9 points ahead: A1 starts at once. Other cells' $300 an hour goes to s3, the soonest reset, 10 points an hour at $30 a point.
    const members = [sub("s1", 59, 84), sub("s2", 34, 126), sub("s3", 84, 42)];
    const one = (more: Partial<SchedulePool> = {}) => projectCell({ now: NOW, slots: 1, products: [product(rows())], pools: [pool(members, more)] }).get("p")!;
    const busy = one({ othersPerHour: 300 });
    expect(busy.todos.A1.startH).toBe(0);
    expect(one().todos.A2.startH).toBeCloseTo(1.4);
    // By 1.4 hours s3 reads 98%, 22 points ahead, and the mean is past 10.
    expect(busy.todos.A2.startH).toBeGreaterThan(1.4);
    // At $300 a point the same spend moves s3 a point an hour, and A2 starts on time.
    expect(one({ othersPerHour: 300, usdPerPoint: new Map([["s3", 300]]) }).todos.A2.startH).toBeCloseTo(1.4);
  });

  it("keeps back the reserve's share of a slot's time under the pace", () => {
    // A $30 pace's week has room for both. Half of each slot kept back, A1's run is 2.8 hours of wall time, so A2 on the one slot starts then.
    const reserve = RESERVE_HOURS.map((h) => ({ h, share: 0.5 }));
    const six = [{ key: "a", placed: true, todos: [todo("A1"), todo("A2")] }];
    const plain = projectCell({ now: NOW, slots: 1, products: [product(six, { pace: { perDay: 30 }, poolId: null })] }).get("p")!;
    const kept = projectCell({ now: NOW, slots: 1, products: [product(six, { pace: { perDay: 30 }, poolId: null })], reserve }).get("p")!;
    expect(plain.todos.A2.startH).toBeCloseTo(1.4);
    expect(kept.todos.A2.startH).toBeCloseTo(2.8);
    expect(kept.poolHold).toBeNull();
  });

  // AFK-3149: what the pace popover's pool sentence says the subscriptions refill a day.
  it("refills each subscription's week up to its ceiling, at its dollars a point, over 7", () => {
    const rates = new Map([["s1", 21], ["s2", 35]]);
    // 100 points at $21, 80 to its ceiling at $35, and 100 at the first guess of $30: (2100 + 2800 + 3000) / 7.
    expect(poolRefillPerDay(pool([sub("s1", 62, 84), sub("s2", 37, 126, 80), sub("s3", 87, 42)], { usdPerPoint: rates }), t0)).toBeCloseTo(7900 / 7);
    // One at its ceiling or its week's end still refills; one its provider stopped, and a paid account, leave the sum.
    const stopped = { ...sub("s2", 37, 126), account: { ...account("s2"), providerStop: { at: iso(-1), reason: "suspended" } } };
    const paid = { ...sub("k1", 0, 84), account: { ...account("k1"), provider: "anthropic" as const }, week: null };
    expect(poolRefillPerDay(pool([sub("s1", 100, 2), stopped, paid], { usdPerPoint: rates }), t0)).toBeCloseTo(2100 / 7);
  });

  // AFK-3255: a schedule asks the pool once for each todo waiting at each moment, hundreds of times a moment at the board's size.
  it("works the pool's hold out once a moment, until a spend or a reset moves a week", () => {
    const run = runPool(pool(twelve()), t0);
    const held = run.hold(0);
    expect(held).toMatchObject({ kind: "meter" });
    expect(run.hold(0)).toBe(held);
    expect(run.clause(held!, "Acme", 0)).toBe(run.clause(held!, "Acme", 0));
    // A spend moves the pick's week, so the next ask works it out again, and reads the spend.
    run.spend(0, 3000);
    const after = run.hold(0);
    expect(after).not.toBe(held);
    expect(after).not.toEqual(held);
    // As does another moment.
    expect(run.hold(0.25)).not.toBe(after);
    // A week rolling over between asks at one moment drops it too: s1 resets at 2 hours, read at 2.25.
    const reset = runPool(pool([sub("s1", 100, 2), sub("s2", 37, 126)], { rate: 1000 }), t0);
    const before = reset.hold(2);
    expect(before).not.toBeNull();
    reset.events(2.5);
    expect(reset.hold(2)).not.toBe(before);
  });

  it("schedules the same sliced as whole, letting a waiting timer run between slices (AFK-3255)", async () => {
    // A cell at the board's size, with the guard holding: 300 todos, each asked of at every moment until the weeks catch up.
    const many = [{ key: "a", placed: true, todos: Array.from({ length: 300 }, (_, i) => todo(`A${i}`)) }];
    const input: CellInput = { now: NOW, slots: 3, products: [product(many)], pools: [pool(twelve())] };
    let ran = 0;
    const timer = setTimeout(() => (ran += 1), 0);
    const sliced = projectCellSliced(input, 0);
    // A settled promise's await would run before any timer; only a turn of the event loop lets this one in.
    expect(ran).toBe(0);
    const out = await sliced;
    clearTimeout(timer);
    expect(ran).toBe(1);
    expect(out).toEqual(projectCell(input));
    expect(out.get("p")!.todos.A0.startH).toBeCloseTo(1);
  });

  it("runs every schedule in flight inside one slice a turn, oldest first (AFK-7200)", async () => {
    const many = [{ key: "a", placed: true, todos: Array.from({ length: 60 }, (_, i) => todo(`A${i}`)) }];
    const input: CellInput = { now: NOW, slots: 3, products: [product(many)], pools: [pool(twelve())] };
    // Turns of the event loop until `done` settles, counted by an immediate of our own each turn.
    const turnsUntil = async (done: Promise<unknown>) => {
      let settled = false;
      void done.then(() => (settled = true));
      let turns = 0;
      while (!settled) {
        await new Promise((resolve) => setImmediate(resolve));
        turns += 1;
      }
      return turns;
    };
    // At a slice of 0 a turn runs one step: one schedule alone takes a turn a step.
    const alone = await turnsUntil(projectCellSliced(input, 0));
    // Three at once take a turn for each step of each, where a slice each would have taken one turn for all three's.
    const finished: number[] = [];
    const three = [0, 1, 2].map((i) => projectCellSliced(input, 0).then((out) => (finished.push(i), out)));
    const together = await turnsUntil(Promise.all(three));
    expect(together).toBeGreaterThanOrEqual(3 * alone - 3);
    // The first asked is the first answered, and each is the whole schedule.
    expect(finished).toEqual([0, 1, 2]);
    for (const out of await Promise.all(three)) expect(out).toEqual(projectCell(input));
  });

  it("shares one slicer between copies of the module, as a route's bundle and the clocks' do (AFK-7200)", async () => {
    const many = [{ key: "a", placed: true, todos: Array.from({ length: 60 }, (_, i) => todo(`A${i}`)) }];
    const input: CellInput = { now: NOW, slots: 3, products: [product(many)], pools: [pool(twelve())] };
    const first = await import("./projection");
    vi.resetModules();
    const second = await import("./projection");
    expect(second.projectCellSliced).not.toBe(first.projectCellSliced);
    // One copy's schedule asked first, then the other's: one queue answers them oldest first, a step a turn between them.
    const finished: string[] = [];
    let turns = 0;
    let settled = false;
    const both = Promise.all([
      first.projectCellSliced(input, 0).then(() => finished.push("first")),
      second.projectCellSliced(input, 0).then(() => finished.push("second")),
    ]).then(() => (settled = true));
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      turns += 1;
    }
    await both;
    let alone = 0;
    let done = false;
    void second.projectCellSliced(input, 0).then(() => (done = true));
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve));
      alone += 1;
    }
    expect(finished).toEqual(["first", "second"]);
    // Two queues would each take a step a turn, and finish together in one's turns.
    expect(turns).toBeGreaterThanOrEqual(2 * alone - 2);
  });

  // AFK-10678: a capped Kiro seat in the schedule, on its month of credits.
  const seat = (id: string, percent: number, resetsAt: string, stopAt: number | null = null, limit: number | null = 10_000): PoolMember => ({
    account: { ...account(id), provider: "kiro", providerSettings: { creditPrice: 0.04 } },
    stopAt,
    week: { utilization: percent / 100, resetsAt, monthly: true, limit },
    budget: null,
  });
  const NOV_1 = "2026-11-01T00:00:00.000Z";

  it("refills a capped seat's credits up to its ceiling, at its price, over the days of its month (AFK-10678)", () => {
    // 98 points of 10,000 credits at $0.04, over October's 31 days.
    expect(poolRefillPerDay(pool([seat("k1", 50, NOV_1, 98)]), t0)).toBeCloseTo((98 * 4) / 31);
    // Beside a subscription each refills its own way, and a seat with no cap refills nothing.
    const mixed = [seat("k1", 50, NOV_1, 98), sub("s1", 62, 84), seat("k2", 0, NOV_1, null, null)];
    expect(poolRefillPerDay(pool(mixed, { usdPerPoint: new Map([["s1", 21]]) }), t0)).toBeCloseTo((98 * 4) / 31 + 2100 / 7);
    expect(poolAccounts(pool(mixed))).toEqual({ accounts: 2, seats: 1 });
  });

  it("refills nothing from a seat whose allowance reads 999,999, 0 or null, and counts it in no pool, as the guard and the gauge read it (AFK-10873)", () => {
    for (const limit of [999_999, 0, null]) {
      expect(poolRefillPerDay(pool([seat("k1", 50, NOV_1, 98, limit)]), t0)).toBe(0);
      expect(poolAccounts(pool([seat("k1", 50, NOV_1, 98, limit)]))).toEqual({ accounts: 0, seats: 0 });
    }
  });

  // AFK-10883: the pace popover's pool line, from the pool's own readers and the projection's hold.
  it("words the pace popover's pool line by what in the pool refills, and the hold's clause where nothing does", () => {
    const line = (members: PoolMember[], more: Partial<SchedulePool> = {}) => {
      const held = poolHoldOf(run(members, product(rows())));
      return poolLimit({ poolRefillPerDay: poolRefillPerDay(pool(members, more), t0), poolAccounts: poolAccounts(pool(members)) }, { poolHold: held });
    };
    const stop = (m: PoolMember): PoolMember => ({ ...m, account: { ...m.account, providerStop: { at: iso(-1), reason: "suspended" } } });
    // One seat with no cap, held by its provider: no figure and no account, the hold's clause.
    const seatLine = line([stop(seat("k1", 50, NOV_1, null, null))]);
    expect(seatLine).not.toMatch(/\$|subscription|refill/);
    expect(seatLine).toMatch(/^K1.*suspended.*\. A higher pace changes nothing\.$/);
    // Subscriptions all held for good, by a credential and a provider.
    const unreadable = { ...sub("s1", 10, 5), account: { ...account("s1"), credentialUnreadable: { at: iso(-1), why: "S1's token could not be read" } } };
    const gone = line([unreadable, stop(sub("s2", 10, 8))]);
    expect(gone).toBe("Acme's accounts are all out of room. A higher pace changes nothing.");
    // A pool with a capped seat, and a pool of subscriptions, at their week's end, keep their refill.
    expect(line([seat("k1", 100, NOV_1, 98)])).toBe("Your Kiro seat refills about $13 a day for every product on it: a higher pace changes nothing.");
    expect(line([sub("s1", 100, 5), sub("s2", 100, 8)], { usdPerPoint: new Map([["s1", 21], ["s2", 21]]) })).toBe(
      "Your subscriptions refill about $600 a day for every product on them: a higher pace changes nothing.",
    );
  });

  it("spends into a capped seat at its own dollars a point, and rolls its month on at its reset to the next month's (AFK-10678)", () => {
    // At 55% of a month half gone (an even month reads 51%), 4 points ahead: nothing holds.
    const run = runPool(pool([seat("k1", 55, NOV_1)]), t0);
    expect(run.hold(0)).toBeNull();
    // $40 is 10 points at $4 a point, 14 ahead; at the first guess of $30 a point it would have been a point and a third.
    run.spend(0, 40);
    const held = run.hold(0);
    expect(held).toMatchObject({ kind: "meter", hold: { why: { rule: "ahead", ahead: 14 } } });
    expect(run.clause(held!, "Acme", 0)).toBe("Acme's Kiro seat is 14 points ahead of its month");
    // Its month rolls on a month at its reset, never a week.
    const soon = runPool(pool([seat("k1", 55, iso(2))]), t0);
    expect(soon.events(2.5)).toContain((Date.parse(monthsFrom(iso(2), 1)) - t0) / H);
    expect(soon.events(2.5)).not.toContain(2 + 7 * 24);
  });

  it("holds a seat under the room rule in dollars, at the pool's rate and tail (AFK-10678)", () => {
    // $112 of room to its ceiling of 98, about 368 hours to 1 Nov: $1 an hour holds, 25 cents doesn't.
    const members = [seat("k1", 70, NOV_1, 98)];
    const held = run(members, product(rows()), { pools: [pool(members, { rate: 1, tail: 10 })] });
    expect(held.todos.A1.startH).toBeGreaterThan(0);
    expect(held.poolHold).toMatchObject({ kind: "meter", clause: "Acme's Kiro seat would run low at the last 3 hours' rate before K1's credits reset" });
    expect(run(members, product(rows()), { pools: [pool(members, { rate: 0.25, tail: 10 })] }).todos.A1.startH).toBe(0);
  });

  it("hands the pool's hold on, and never the pace's", () => {
    const meter = { kind: "meter" as const, untilAt: iso(3), clause: "Acme's subscriptions are 12 points ahead of their weeks" };
    expect(poolHoldOf({ poolHold: meter })).toEqual(meter);
    expect(poolHoldOf({ poolHold: { kind: "pace", untilAt: iso(3), clause: "the last 7 days spent $840, a week at $120 a day" } })).toBeNull();
    expect(poolHoldOf({ poolHold: null })).toBeNull();
  });
});

describe("SCHEDULE_HOLDS", () => {
  it("places every kind of hold admission meets, modelled or left out with its reason (AFK-3144)", () => {
    expect(Object.keys(SCHEDULE_HOLDS).sort()).toEqual(
      ["account", "adoption", "cell", "holder", "kill-switch", "meter", "never", "pace", "paused", "revive-held", "room", "slots", "spend-ceiling"],
    );
    for (const place of Object.values(SCHEDULE_HOLDS) as HoldPlace[]) expect(place.modelled ? place.how : place.why).toBeTruthy();
    // A new kind of hold fails the typecheck until it is placed.
    // @ts-expect-error "a-new-kind" is not placed
    const placed: Record<Hold["kind"] | "a-new-kind", HoldPlace> = SCHEDULE_HOLDS;
    expect(placed).toBe(SCHEDULE_HOLDS);
  });
});

/** A bar as the Roadmap draws it (AFK-3147): landing is work, waiting on you and gaps are nothing running. */
describe("drawn", () => {
  it("folds a landing into the work beside it, and draws waiting on you and a rest as nothing running", () => {
    const spans = [
      { kind: "work" as const, fromH: 0, toH: 2 },
      { kind: "landing" as const, fromH: 2, toH: 2.5 },
      // A rest, holding no span, then a wake.
      { kind: "work" as const, fromH: 4, toH: 4.2 },
      { kind: "you" as const, fromH: 4.2, toH: 5.4 },
    ];
    expect(drawn(spans, 0, 5.4)).toEqual([
      { kind: "work", fromH: 0, toH: 2.5 },
      { kind: "idle", fromH: 2.5, toH: 4 },
      { kind: "work", fromH: 4, toH: 4.2 },
      { kind: "idle", fromH: 4.2, toH: 5.4 },
    ]);
  });

  it("lets one todo's work cover another's wait on you, and starts a todo under way at now", () => {
    expect(
      drawn(
        [
          { kind: "you", fromH: 0, toH: 1.2 },
          { kind: "work", fromH: 0.5, toH: 3 },
        ],
        0,
        3,
      ),
    ).toEqual([
      { kind: "idle", fromH: 0, toH: 0.5 },
      { kind: "work", fromH: 0.5, toH: 3 },
    ]);
  });
});

describe("the slots a Kubernetes-placed cell runs at (AFK-2627)", () => {
  const to = "2026-10-29T00:00:00.000Z";
  const at = (h: number) => new Date(Date.parse(to) - h * 3_600_000).toISOString();
  const live = (from: number, until: number, n: number) => Array.from({ length: n }, () => ({ filedAt: at(400), from: at(from), to: at(until) }));

  it("is the median of the Dos running while one waited, rounded down, the waiting left out", () => {
    // Ten hours with three running and one waiting; four more with five running and one waiting; idle hours besides.
    const stretches = [...live(100, 90, 3), ...live(100, 90, 1), ...live(50, 46, 5), ...live(50, 46, 1), ...live(30, 10, 1)];
    const waits = [{ from: at(100), to: at(90) }, { from: at(50), to: at(46) }];
    expect(queueSlotsFrom(stretches, waits, to)).toBe(3);
  });

  it("reads two Dos waiting at once as two, their stretches being one a Do's wait", () => {
    // Five live for ten hours, two of them waiting: three running.
    const stretches = live(30, 20, 5);
    const waits = [{ from: at(30), to: at(20) }, { from: at(30), to: at(20) }];
    expect(queueSlotsFrom(stretches, waits, to)).toBe(3);
  });

  it("is at least one, and null where no Do waited", () => {
    expect(queueSlotsFrom(live(10, 5, 1), [{ from: at(10), to: at(5) }], to)).toBe(1);
    expect(queueSlotsFrom(live(10, 5, 4), [], to)).toBeNull();
  });

  // A new hub leader's first read of a cell's use held its thread 948 ms, on
  // 1,753 waits and the Dos' live stretches of 14 days (AFK-6139).
  const world = (waitCount: number, liveCount: number) => {
    let seed = 7;
    const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    // Some reach back past the window and some forward past `to`, as the store's cut rows can't, to hold the edges.
    const span = (longest: number) => {
      const from = rand() * 15 * 24 - 12;
      return { from: at(from + 2), to: at(from + 2 - rand() * longest) };
    };
    return {
      waits: Array.from({ length: waitCount }, () => span(3)),
      stretches: Array.from({ length: liveCount }, () => ({ filedAt: at(rand() * 16 * 24), ...span(12) })),
    };
  };
  // The reading before AFK-6139, hour by hour over every stretch.
  const before = (stretches: readonly { from: string; to: string }[], waits: readonly { from: string; to: string }[]) => {
    const end = Date.parse(to);
    const overlap = (xs: readonly { from: string; to: string }[], a: number, b: number) =>
      xs.reduce((n, x) => n + Math.max(0, Math.min(Date.parse(x.to), b) - Math.max(Date.parse(x.from), a)), 0);
    const hours: number[] = [];
    for (let a = end - 14 * 86_400_000; a < end; a += 3_600_000) {
      const waiting = overlap(waits, a, a + 3_600_000);
      if (waiting > 0) hours.push(Math.max(0, overlap(stretches, a, a + 3_600_000) - waiting) / 3_600_000);
    }
    if (hours.length === 0) return null;
    hours.sort((x, y) => x - y);
    const mid = hours.length / 2;
    return Math.max(1, Math.floor((hours.length % 2 ? hours[Math.floor(mid)] : (hours[mid - 1] + hours[mid]) / 2) + 1e-9));
  };

  it("reads what it read hour by hour", () => {
    for (const [w, l] of [[0, 50], [5, 3], [40, 200], [300, 2_000]] as const) {
      const { waits, stretches } = world(w, l);
      expect(queueSlotsFrom(stretches, waits, to)).toBe(before(stretches, waits));
    }
  });

  it("reads a hub's cell, and its reserve, well inside the stall log's 500 ms", () => {
    // The hub's 1,753 waits; its 30,441 Dos' status moves in 16 days are at most that many live stretches.
    const { waits, stretches } = world(1_753, 30_441);
    const t0 = performance.now();
    queueSlotsFrom(stretches, waits, to);
    reserveFrom(stretches, to);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe("a lane whose every todo waits on a need (AFK-7090)", () => {
  const todo = (ref: string, more: object = {}) => ({ ref, inEpic: true, ...more });
  const chore = (ref: string) => ({ ref, inEpic: false });
  const upkeep = Array.from({ length: 40 }, (_, i) => chore(`U${i + 1}`));
  // 13 Nov's shape: the Roadmap's open todos all need one under way, beside a long upkeep lane.
  const roadmap = [todo("NEED", { startedAt: at(-1), underWay: "running" }), todo("R1", { needs: ["NEED"] }), todo("R2", { needs: ["NEED"] }), todo("R3", { needs: ["R1"] })];
  // The sweep's sequence at now: nothing in the Roadmap's lane can start, so it all follows upkeep (`interleaveStartable`).
  const order = ["NEED", ...upkeep.map((t) => t.ref), "R1", "R2", "R3"];
  const run = (lanes?: ProjectionInput["lanes"]) =>
    project(
      input([{ key: "r", placed: true, todos: roadmap }], {
        upkeep,
        order,
        lanes,
        slots: 2,
        pace: { perDay: null },
        open: new Set([...roadmap, ...upkeep].map((t) => t.ref)),
      }),
    );

  it("starts a dependent at its lane's next turn once its need is projected done, not after the upkeep lane", () => {
    const frozen = run();
    const p = run({ share: 25, startedToday: ["upkeep", "upkeep"] });
    const needDone = p.todos.NEED.endH;
    // In the order read at now, R1 waits behind all 40 upkeep todos.
    expect(frozen.todos.R1.startH).toBeGreaterThan(frozen.todos.U40.startH);
    // Taking the turns as the sweep does, R1 starts in the first slot that frees once NEED is done, R2 in the one after.
    const frees = [...new Set(Object.values(p.todos).map((x) => x.endH))].filter((h) => h >= needDone - 1e-9).sort((a, b) => a - b);
    expect(p.todos.R1.startH).toBeCloseTo(frees[0]);
    expect(p.todos.R2.startH).toBeLessThanOrEqual(frees[1] + 1e-9);
    expect(p.todos.R1.startH).toBeLessThan(p.todos.U10.startH);
    // R3 needs R1, and takes the lane's turn once R1 is done.
    expect(p.todos.R3.startH).toBeGreaterThanOrEqual(p.todos.R1.endH - 1e-9);
    expect(p.todos.R3.startH).toBeLessThan(p.todos.U20.startH);
    // So the Roadmap runs out hours sooner than behind the whole upkeep lane.
    expect(p.runOutH!).toBeLessThan(frozen.runOutH! / 2);
  });

  it("starts what can start at now in the order the sweep reads, so no start the board shows moves", () => {
    const able = [todo("A1"), todo("A2"), todo("A3")];
    const chores = upkeep.slice(0, 3);
    // interleaveStartable at 25% with nothing started today: three of the Roadmap's, then one of upkeep's.
    const sequence = ["A1", "A2", "A3", "U1", "U2", "U3"];
    const both = (lanes?: ProjectionInput["lanes"]) =>
      project(input([{ key: "a", placed: true, todos: able }], { upkeep: chores, order: sequence, lanes, slots: 1, pace: { perDay: null }, open: new Set(sequence) }));
    const frozen = both();
    const p = both({ share: 25, startedToday: [] });
    expect(sequence.map((r) => p.todos[r].startH)).toEqual(sequence.map((r) => frozen.todos[r].startH));
  });

  it("counts today's starts against the share, as the sweep does", () => {
    // Upkeep is a start behind its 25% after three of the Roadmap's today, so U1 goes before A1.
    const able = [todo("A1"), todo("A2")];
    const p = project(
      input([{ key: "a", placed: true, todos: able }], {
        upkeep: [chore("U1")],
        order: ["A1", "A2", "U1"],
        lanes: { share: 25, startedToday: ["roadmap", "roadmap", "roadmap"] },
        slots: 1,
        pace: { perDay: null },
        open: new Set(["A1", "A2", "U1"]),
      }),
    );
    expect(p.todos.U1.startH).toBe(0);
    expect(p.todos.A1.startH).toBeGreaterThan(0);
  });

  it("counts the share from nothing again after midnight", () => {
    // After two of the Roadmap's today, A1 takes the next turn, which leaves upkeep a start owed. A1 runs past midnight,
    // so the next turn is counted afresh and goes to the Roadmap; counted on from today, it would be upkeep's.
    const run = (todayEnds: string) =>
      project(
        input([{ key: "a", placed: true, todos: [todo("A1"), todo("A2")] }], {
          upkeep: [chore("U1")],
          order: ["A1", "U1", "A2"],
          lanes: { share: 25, startedToday: ["roadmap", "roadmap"] },
          todayEnds,
          slots: 1,
          pace: { perDay: null },
          open: new Set(["A1", "A2", "U1"]),
        }),
      );
    const late = run(at(1));
    expect(late.todos.A1.startH).toBe(0);
    expect(late.todos.A2.startH).toBeCloseTo(1.4);
    const same = run(at(8));
    expect(same.todos.U1.startH).toBeCloseTo(1.4);
  });
});

describe("a tried pace at a low pace (AFK-11366)", () => {
  const product = (n: number, perDay: number): CellProduct => {
    const refs = Array.from({ length: n }, (_, i) => `A${i}`);
    return {
      productId: "p",
      clientId: "acme",
      rows: [{ key: "a", placed: true, todos: refs.map((ref) => ({ ref, inEpic: true })) }],
      open: new Set(refs),
      pace: { perDay },
      averages: AVERAGES,
      overheadPerDay: 1,
    };
  };
  /** Turns of the event loop until `done` settles: at a slice of 0, a schedule alone takes a turn a step. */
  const turnsUntil = async (done: Promise<unknown>) => {
    let settled = false;
    void done.then(
      () => (settled = true),
      () => (settled = true),
    );
    let turns = 0;
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      turns += 1;
    }
    return turns;
  };

  it("takes no more steps at a pace that holds the product most of each week than at one that never holds it", async () => {
    // A hundred todos at $500 a day never meet the pace; at $5 a day each start waits for the week's spend to roll
    // off, and a look an hour stepped tens of thousands of hours before the last of them started.
    const cell = (perDay: number): CellInput => ({ now: NOW, slots: 3, products: [product(100, perDay)] });
    const free = await turnsUntil(projectCellSliced(cell(500), 0));
    const held = await turnsUntil(projectCellSliced(cell(5), 0));
    const out = projectCell(cell(5)).get("p")!;
    expect(out.runOutH).not.toBeNull();
    expect(out.runOutH!).toBeGreaterThan(24 * 7 * 4);
    expect(held).toBeLessThan(2 * free);
  });

  it("lifts a stop at the roll-off an hourly look would have lifted it at, however far into the week", () => {
    const rows = [{ key: "a", placed: true, todos: [{ ref: "A1", inEpic: false }, { ref: "A2", inEpic: false }] }];
    const startOf = (spentHours: Record<string, number>, overheadPerDay = 1) =>
      project(input(rows, { pace: { perDay: 10 }, overheadPerDay, spentHours })).todos.A1.startH;
    // $75 of a $70 week: the first hour to roll off, 2.5 hours on, leaves $70 and a little overhead, still the week;
    // the second, an hour later, leaves $50.
    expect(startOf({ [at(-166)]: 5, [at(-165)]: 20, [at(-100)]: 50 })).toBeCloseTo(3.5);
    // All of it spent 100 hours ago: nothing lifts the stop until it rolls off, 68.5 hours on.
    expect(startOf({ [at(-100)]: 75 })).toBeCloseTo(68.5);
  });

  it("starts work for a product whose overhead fills its pace where a roll-off dips its window under, as the gate would", () => {
    const rows = [{ key: "a", placed: true, todos: [{ ref: "A1", inEpic: false }] }];
    // $10 a day of overhead on a $10 pace, and the week's $70 spent an hour ago: as it rolls off, 167.5 hours on, the
    // window holds 167.5 hours of overhead, a half hour short of the week, and the gate lets a start through.
    const p = project(input(rows, { pace: { perDay: 10 }, overheadPerDay: 10, spentHours: { [at(-1)]: 70 } }));
    expect(p.todos.A1.startH).toBeCloseTo(167.5);
    const gate = (h: number) => paceHold({ perDay: 10, sevenDaysUsd: (h < 167.5 ? 70 : 0) + (10 / 24) * h, incidentWeekUsd: 0, incident: false });
    expect(gate(167.4)).not.toBeNull();
    expect(gate(167.5)).toBeNull();
    // Where no roll-off dips it under, nothing ever starts, and the schedule takes no step looking.
    expect(project(input(rows, { pace: { perDay: 10 }, overheadPerDay: 12, spentHours: { [at(-1)]: 70 } })).todos).toEqual({});
  });

  it("names the first roll-off that takes a window under the week, and none past a week on", () => {
    const window = [
      { h: -165.5, usd: 5 },
      { h: -164.5, usd: 20 },
      { h: -99.5, usd: 50 },
    ];
    // The first roll-off leaves $70 and what overhead accrued, still the week; the second leaves $50 and it.
    expect(liftAt({ window, windowUsd: 75, weekUsd: 70, perHour: 1 / 24 }, 0)).toBeCloseTo(3.5);
    // At the week exactly it names the moment, early rather than late: the step there reads the window itself.
    expect(liftAt({ window, windowUsd: 75, weekUsd: 70, perHour: 0 }, 0)).toBeCloseTo(2.5);
    // What accrues until then counts: at $100 an hour no roll-off in the week takes it under.
    expect(liftAt({ window, windowUsd: 75, weekUsd: 70, perHour: 100 }, 0)).toBeNull();
    // An hour at the window's very edge rolls off just after now, not at it.
    expect(liftAt({ window: [{ h: -168, usd: 75 }], windowUsd: 75, weekUsd: 70, perHour: 0 }, 0)).toBeGreaterThan(0);
  });

  it("drops a schedule whose signal aborts, running none of its steps, and answers the rest", async () => {
    const input: CellInput = { now: NOW, slots: 3, products: [product(30, 300)] };
    const alone = await turnsUntil(projectCellSliced(input, 0));
    const stepped = new AbortController();
    const first = projectCellSliced(input, 0);
    const passed = projectCellSliced(input, 0, stepped.signal);
    const last = projectCellSliced(input, 0);
    const reason = new Error("a later pace was tried");
    stepped.abort(reason);
    await expect(passed).rejects.toBe(reason);
    // The two left take a turn a step each, the dropped one none.
    expect(await turnsUntil(Promise.all([first, last]))).toBeLessThanOrEqual(2 * alone + 1);
    expect(await last).toEqual(projectCell(input));
    // One already dropped never joins the queue.
    await expect(projectCellSliced(input, 0, stepped.signal)).rejects.toBe(reason);
  });
});
