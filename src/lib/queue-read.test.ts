import { describe, expect, it } from "vitest";
import type { Hold } from "./admission";
import type { CellSessionReport } from "./cells/types";
import type { DueRest } from "./domain/activity";
import type { QueueProduct, QueueStatus } from "./domain/chrome-status";
import type { ListedTodo } from "./domain/todos";
import type { ProductOrder } from "./order";
import type { PoolWorld } from "./pool-read";
import { forTodo, readQueue, type QueueReader, type QueueWorld } from "./queue-read";
import type { HeldCell } from "./queue-words";
import type { QueuedStand } from "./queued-stand";

/**
 * `read_queue` (AFK-14642): each field worded from its structured source,
 * against a queue built here, and each kept by the cut (AFK-14631's ruling)
 * for a reader on acme's product where an account sits in a pool at All
 * clients and the cell is shared with globex.
 */

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const ACME = { id: "p-acme", name: "Acme app", clientId: "c-acme" };

/** A todo as the order lists it; only what the tool reads. */
function todo(ref: string, over: Partial<ListedTodo> = {}): ListedTodo {
  return {
    id: `id-${ref}`, ref, productId: ACME.id, state: "open", onActivityAt: null, incidentAt: null, stoppedAt: null, stoppedBy: null, icedAt: null,
    surfacesOn: null, hold: null, awaits: null, startFailedAt: null, startFailures: 0, startFailedWhy: null, restAt: null, waitMetAt: null, ...over,
  } as unknown as ListedTodo;
}

/** A pool world whose product pool sits at `at`: the product, its client or All clients, an account `Max-1` at its stop. */
function pools(at: "product" | "client" | "all"): PoolWorld {
  const from = at === "all" ? { kind: "all" as const } : at === "client" ? { kind: "client" as const, id: "c-acme" } : { kind: "product" as const, id: ACME.id };
  return {
    poolOf: (level: never) => ({ level, from, own: true, inEffect: true, whyNot: null, members: [] }),
    backAt: () => "2026-12-21T15:00:00.000Z",
    pickAt: () => ({ account: null, passed: [{ accountName: "Max-1", until: "2026-12-21T15:00:00.000Z" }], backAt: "2026-12-21T15:00:00.000Z" }),
    nameOf: (l: { kind: string }) => (l.kind === "all" ? "All clients" : "Acme"),
    clientOf: () => "c-acme",
  } as unknown as PoolWorld;
}

const SHARED: HeldCell = { id: "cell-1", name: "Shared cell", kind: "hosted", pause: null };

/** The local cell off a hub, as capacity's decider gives it to every product, whose clients' cell_id is null. */
const LOCAL: HeldCell = { id: "local", name: "Local cell", kind: "local", pause: null };

function product(over: Partial<QueueProduct> = {}): QueueProduct {
  return { productId: ACME.id, queued: 3, stalled: 1, live: 1, liveSince: null, next: { ref: "AFK-1", at: 0 }, runOutAt: "2026-12-30T00:00:00.000Z", accountAtLimit: false, accountStop: null, accountHeld: 0, overCeiling: false, paceHold: null, meterHold: null, ...over };
}

/** A report of the cell: acme's idle exploration and working Do placed, globex's role placed, a Do of each waiting for room. */
const REPORT: CellSessionReport = {
  budget: { memoryBytes: 8e9, reserveBytes: 1e9 },
  server: "s",
  sandboxes: [
    { session: "s-acme-explore", job: "explore", mode: "Running", memoryBytes: 2e9, node: "n1" },
    { session: "s-acme-do", job: "do", mode: "Running", memoryBytes: 3e9, node: "n1" },
    { session: "s-acme-verify", job: "verify", mode: "Running", memoryBytes: 1e9, node: "n1" },
    { session: "s-globex-role", job: "tech_lead", mode: "Running", memoryBytes: 2e9, node: "n1" },
    { session: "s-acme-wait", job: "do", mode: "Running", memoryBytes: 3e9, node: null, waiting: "room" },
    { session: "s-globex-wait", job: "do", mode: "Running", memoryBytes: 3e9, node: null, waiting: "room" },
  ],
} as unknown as CellSessionReport;

interface Built {
  qp?: QueueProduct | null;
  cell?: HeldCell;
  pool?: "product" | "client" | "all";
  /** Whether the cell serves globex's client too, as clientsServedBy decides it. */
  shared?: boolean;
  kill?: boolean;
  row?: { hold: string; at: string } | null;
  inOrder?: ListedTodo[];
  unchecked?: string[];
  needs?: Record<string, ListedTodo[]>;
  /** Other todos the orders hold, a delivery's carrier among them. */
  others?: ListedTodo[];
  incidents?: ListedTodo[];
  stamps?: Record<string, { kind: string; since: string }>;
  parked?: DueRest[];
  heldParked?: string[];
  stands?: Record<string, QueuedStand>;
}

/** Session ids as the room picture names them, globex's on globex's client. */
const sessionsNamed = async (ids: string[]) => new Map(ids.map((id) => [id, { name: id.replace("s-", "AFK-"), clientId: id.includes("globex") ? "c-globex" : "c-acme" }]));

/** Each session live, acme's Do working and the rest idle, each one endsForRoom would end: only those placedBeside lists are said to be. */
const liveAs = (id: string) => ({ status: id === "s-acme-do" ? "running" : "idle", since: NOW - 3_600_000, mayEndForRoom: async () => true });

/** The product's latest sweep_holds row, its stored line naming globex as a frozen line can. */
const rowOf = (row: Built["row"]) => async () => (row ? ({ productId: ACME.id, at: row.at, release: null, hold: row.hold, line: "a frozen line naming globex", ref: null, waiting: 1, ended: null } as never) : null);

function world(given: Built = {}): QueueWorld {
  const b = { inOrder: [], others: [], incidents: [], unchecked: [], needs: {}, stamps: {}, parked: [], heldParked: [], stands: {}, ...given };
  const order = { productId: ACME.id, inOrder: new Set(b.inOrder.map((t) => t.id)), unchecked: new Set(b.unchecked), incidents: b.incidents } as unknown as ProductOrder;
  const status = { products: b.qp === null ? [] : [b.qp ?? product()], cells: [] } as unknown as QueueStatus;
  const all = [...b.inOrder, ...b.others, ...b.incidents];
  return {
    status: async () => status,
    pools: Promise.resolve(pools(b.pool ?? "all")),
    killSwitch: async () => (b.kill ? ({ act: "engage", at: "2026-12-21T11:00:00.000Z" } as never) : null),
    sweepHold: rowOf(b.row),
    orders: async () => ({ byProduct: new Map([[ACME.id, order]]), needs: new Map(Object.entries(b.needs)), todos: new Map(all.map((t) => [t.id, t])) }),
    cell: async () => b.cell ?? SHARED,
    served: async () => (b.shared === false ? ["c-acme"] : ["c-acme", "c-globex"]),
    rests: async () => ({ held: new Map(b.heldParked.map((id) => [id, ["GLX-9"]])), rows: b.parked }),
    stand: async (t) => (b.stands as Record<string, QueuedStand>)[t.id] ?? { kind: "hold", hold: null },
    incidentWaits: async () => new Map(Object.entries(b.stamps)),
    report: () => REPORT,
    beside: () => ["s-acme-explore", "s-globex-role"],
    live: liveAs,
    sessions: sessionsNamed,
  };
}

const READER: QueueReader = { platform: false, sight: { all: null, clients: {}, products: { [ACME.id]: "viewer" } }, clientId: "c-acme" };
const AFK_OWN: QueueReader = { platform: true, sight: { all: "admin", clients: {}, products: {} } as never, clientId: "c-afk" };

const read = (b: Built = {}, reader = READER) => readQueue(world(b), ACME, reader, NOW);

/** Nothing of another client: globex, its work, an account name from a pool at All clients, or a count across a shared cell. */
function leaksNothing(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/globex|GLX-|Max-1|\d+ ahead|all \d+ of/i);
}

describe("read_queue's fields, each from its structured source (AFK-14642)", () => {
  it("counts the product's own work from its QueueProduct", async () => {
    const a = await read();
    expect(a).toMatchObject({ product: "Acme app", queued: 3, live: 1, stalled: 1, runOutAt: "2026-12-30T00:00:00.000Z" });
  });

  it("says the sweep's hold from the kill switch and the product's sweep_holds row, kind and since only", async () => {
    expect((await read({ kill: true })).sweep).toEqual({ kind: "kill-switch", line: "the kill switch is engaged", since: "2026-12-21T11:00:00.000Z" });
    const failed = await read({ row: { hold: "sweep-failed", at: "2026-12-21T10:00:00.000Z" } });
    expect(failed.sweep).toEqual({ kind: "sweep-failed", line: "the ready sweep failed at the last tick", since: "2026-12-21T10:00:00.000Z" });
    leaksNothing(failed);
    expect((await read({ row: { hold: "cell", at: "2026-12-21T10:00:00.000Z" } })).sweep).toBeNull();
  });

  it("gives since from the row's kind and at, never its frozen line", async () => {
    const a = await read({ row: { hold: "cell", at: "2026-12-21T10:00:00.000Z" } });
    expect(a.since).toEqual({ kind: "cell", at: "2026-12-21T10:00:00.000Z" });
    leaksNothing(a);
  });

  it("names the next todo and the first hold it meets, in admission's order", async () => {
    const holds: [Partial<QueueProduct>, HeldCell | undefined, string, string][] = [
      [{ overCeiling: true, paceHold: "x" }, undefined, "spend-ceiling", "the spend ceiling on this product holds new work"],
      [{ paceHold: "the last 7 days spent $840, a week at $120 a day" }, { ...SHARED, pause: { strength: "todos", at: "t", by: null, sinceJoin: false } }, "paused", "Shared cell is paused (todos)"],
      [{ paceHold: "the last 7 days spent $840, a week at $120 a day", accountAtLimit: true }, undefined, "pace", "the product's pace holds it: the last 7 days spent $840, a week at $120 a day"],
      [{ accountAtLimit: true, meterHold: "m" }, undefined, "account", "an account in the product's pool is stopped, back at 2026-12-21T15:00:00.000Z"],
      [{ meterHold: "Acme's subscription is 12 points ahead", roomKept: { level: "All clients", line: "r" } }, undefined, "meter", "the meter guard holds new starts for the client"],
      [{ roomKept: { level: "All clients", line: "the room left on All clients' accounts is kept" } }, undefined, "room", "the room left on the pool's accounts is kept for the sessions running there"],
      [{ roomHold: { cellId: "cell-1", cell: "Shared cell", ahead: 4 } }, undefined, "cell", "waiting for room in Shared cell"],
    ];
    for (const [over, cell, kind, line] of holds) {
      const a = await read({ qp: product(over), cell });
      expect(a.next).toEqual({ ref: "AFK-1", hold: { kind, line } });
    }
    expect((await read()).next).toEqual({ ref: "AFK-1", hold: null });
  });

  it("lists the order's todos the sweep can't start, each with why", async () => {
    const needed = todo("AFK-7");
    const a = await read({
      inOrder: [
        todo("AFK-2", { stoppedAt: "2026-12-20T00:00:00.000Z" }),
        todo("AFK-3", { icedAt: "2026-12-20T00:00:00.000Z" }),
        todo("AFK-4"),
        todo("AFK-5", { startFailedAt: new Date(NOW - 60_000).toISOString(), startFailures: 3, startFailedWhy: "its pod was refused" }),
        todo("AFK-6"),
        todo("AFK-8"),
      ],
      unchecked: ["id-AFK-4"],
      needs: { "id-AFK-6": [needed] },
    });
    expect(a.outside.map((o) => [o.ref, o.kind])).toEqual([["AFK-2", "stopped"], ["AFK-3", "iced"], ["AFK-4", "readiness"], ["AFK-5", "backoff"], ["AFK-6", "needs"]]);
    expect(a.outside.find((o) => o.ref === "AFK-6")!.line).toBe("it needs AFK-7 done first");
    expect(a.outside.find((o) => o.ref === "AFK-5")!.line).toMatch(/^its pod was refused; next try at 2026-12-21T12:/);
  });

  it("lists parked Dos with the hold each revive meets, and since when", async () => {
    const parked = [
      todo("AFK-10", { waitMetAt: "2026-12-21T09:00:00.000Z" }),
      todo("AFK-11", { restAt: "2026-12-21T08:00:00.000Z" }),
      todo("AFK-12", { restAt: "2026-12-21T08:00:00.000Z" }),
    ] as DueRest[];
    const a = await read({
      parked,
      stands: { "id-AFK-10": { kind: "verify" }, "id-AFK-11": { kind: "hold", hold: { kind: "cell", cell: "Shared cell", ahead: 2 } } },
      heldParked: [],
    });
    expect(a.parked).toEqual([
      { ref: "AFK-10", kind: "verify", line: "the Verify is still reading the change", since: "2026-12-21T09:00:00.000Z" },
      { ref: "AFK-11", kind: "cell", line: "waiting for room in Shared cell", since: "2026-12-21T08:00:00.000Z" },
      { ref: "AFK-12", kind: "none", line: "resuming now", since: "2026-12-21T08:00:00.000Z" },
    ]);
  });

  it("lists open incidents by their stamp's kind and since, never its stored line", async () => {
    const inc = todo("AFK-20", { incidentAt: "2026-12-21T07:00:00.000Z" });
    const a = await read({ incidents: [inc], stamps: { "id-AFK-20": { kind: "cell", since: "2026-12-21T07:05:00.000Z" } } });
    expect(a.incidents).toEqual([{ ref: "AFK-20", kind: "cell", line: "waiting for room in the cell", since: "2026-12-21T07:05:00.000Z" }]);
  });

  it("pictures the room: the reader's client's sessions placed and waiting, and which idle ones afk may end", async () => {
    const a = await read();
    expect(a.room).toEqual({
      cell: "Shared cell",
      reported: true,
      placed: [
        { session: "AFK-acme-explore", job: "explore", memoryBytes: 2e9, state: "idle", since: "2026-12-21T11:00:00.000Z", endsForRoom: true },
        { session: "AFK-acme-do", job: "do", memoryBytes: 3e9, state: "working", since: "2026-12-21T11:00:00.000Z", endsForRoom: false },
        { session: "AFK-acme-verify", job: "verify", memoryBytes: 1e9, state: "idle", since: "2026-12-21T11:00:00.000Z", endsForRoom: false },
      ],
      waiting: [{ session: "AFK-acme-wait", job: "do", memoryBytes: 3e9, since: "2026-12-21T11:00:00.000Z" }],
    });
  });

  it("keeps to what names one todo, and says where nothing does", async () => {
    const a = await read({ inOrder: [todo("AFK-3", { icedAt: "2026-12-20T00:00:00.000Z" })] });
    expect(forTodo(a, "AFK-3")).toMatchObject({ outside: [{ ref: "AFK-3", kind: "iced" }] });
    expect(forTodo(a, "AFK-1")).toMatchObject({ next: { ref: "AFK-1" } });
    expect(forTodo(a, "AFK-99")).toBeNull();
  });
});

describe("read_queue's cut, field by field (AFK-14631's ruling)", () => {
  it("next: no account name from a pool at All clients, no count across a shared cell", async () => {
    for (const over of [{ accountAtLimit: true }, { roomHold: { cellId: "cell-1", cell: "Shared cell", ahead: 4 } }, { meterHold: "Globex and Acme run 12 points ahead" }]) {
      leaksNothing(await read({ qp: product(over) }));
    }
  });

  it("next: names the account where the pool is the product's or its client's", async () => {
    for (const pool of ["product", "client"] as const) {
      const a = await read({ qp: product({ accountAtLimit: true }), pool });
      expect(a.next!.hold!.line).toBe("Max-1 is stopped, back at 2026-12-21T15:00:00.000Z");
    }
  });

  it("outside: a need on globex's product is only counted, and a delivery's carrier it can't read goes unnamed", async () => {
    const theirs = todo("GLX-9", { productId: "p-globex" });
    const ours = todo("AFK-30");
    const a = await read({
      inOrder: [
        todo("AFK-31"),
        todo("AFK-32", { awaits: { kind: "delivery", target: "prd", repo: "app", commit: "abc1234", by: "GLX-9" } }),
        todo("AFK-33", { awaits: { kind: "delivery", target: "prd", repo: "app", commit: "abc1234", by: "AFK-30" } }),
        todo("AFK-34", { awaits: { kind: "install", commit: "def5678" } }),
        todo("AFK-35", { awaits: { kind: "check", check: { kind: "credential", scope: "client", name: "GLOBEX_TOKEN" } } as never }),
      ],
      needs: { "id-AFK-31": [theirs, ours] },
      others: [theirs, ours],
    });
    leaksNothing(a);
    const line = (ref: string) => a.outside.find((o) => o.ref === ref)!.line;
    expect(line("AFK-31")).toBe("it needs AFK-30, 1 item on a product you can't see done first");
    expect(line("AFK-32")).toBe("it waits for prd to carry a commit of app");
    expect(line("AFK-33")).toBe("it waits for prd to carry a commit of app, which AFK-30 delivers");
    expect(line("AFK-34")).not.toContain("def5678");
  });

  it("parked: a Do held by pace, holder, never or revive-held gives its kind and since, and nothing of another client", async () => {
    const holds: Hold[] = [
      { kind: "pace", line: "the last 7 days spent $840, a week at $120 a day" },
      { kind: "holder", why: "Globex's subscription doesn't serve its owner" },
      { kind: "never", why: "no node of globex-gpu's pool can hold it" },
      { kind: "revive-held", why: "session GLX-9's transcript is not carried" },
      { kind: "account", stop: "Max-1 is at its weekly limit" },
      { kind: "cell", cell: "Shared cell", ahead: 3 },
      { kind: "meter", line: "Globex's subscription is 12 points ahead" },
      { kind: "room", line: "the room left on All clients' accounts is kept" },
      { kind: "slots", cell: "Shared cell", ceiling: 4 },
    ];
    const parked = holds.map((_, i) => todo(`AFK-4${i}`, { restAt: "2026-12-21T08:00:00.000Z" })) as DueRest[];
    const stands = Object.fromEntries(holds.map((hold, i) => [`id-AFK-4${i}`, { kind: "hold", hold } as QueuedStand]));
    const a = await read({ parked, stands, heldParked: [] });
    leaksNothing(a);
    expect(a.parked.map((p) => [p.kind, p.since])).toEqual(holds.map((h) => [h.kind, "2026-12-21T08:00:00.000Z"]));
    expect(a.parked[0].line).toBe("the product's pace holds it: the last 7 days spent $840, a week at $120 a day");
  });

  it("parked: a Do an open need holds names its needs through the cut", async () => {
    const parked = [todo("AFK-50", { restAt: "2026-12-21T08:00:00.000Z" })] as DueRest[];
    const theirs = todo("GLX-9", { productId: "p-globex" });
    const a = await read({ parked, heldParked: ["id-AFK-50"], needs: { "id-AFK-50": [theirs] }, others: [theirs] });
    expect(a.parked[0]).toMatchObject({ kind: "needs", line: "it needs 1 item on a product you can't see done first" });
    leaksNothing(a);
  });

  it("incidents: a stamp's kind is worded from its own standing, its needs cut, never the stored line", async () => {
    const theirs = todo("GLX-9", { productId: "p-globex" });
    const inc = todo("AFK-60", { incidentAt: "2026-12-21T07:00:00.000Z" });
    const a = await read({
      incidents: [inc, todo("AFK-61", { incidentAt: "2026-12-21T07:00:00.000Z" })],
      stamps: { "id-AFK-60": { kind: "needs", since: "2026-12-21T07:05:00.000Z" }, "id-AFK-61": { kind: "account", since: "2026-12-21T07:05:00.000Z" } },
      needs: { "id-AFK-60": [theirs] },
      others: [theirs],
    });
    leaksNothing(a);
    expect(a.incidents.map((i) => i.line)).toEqual(["it needs 1 item on a product you can't see done first", "an account in the product's pool is stopped"]);
  });

  it("room: none of globex's sessions, and no figures for a cell globex is on", async () => {
    const a = await read();
    leaksNothing(a);
    expect(a.room!.figures).toBeUndefined();
  });

  it("room: a cell no other client names gives its own figures, from its own report", async () => {
    const a = await read({ shared: false });
    expect(a.room!.figures).toEqual({ memoryBytes: 8e9, reserveBytes: 1e9, askedBytes: 14e9, sessions: 6, waiting: 2 });
  });

  it("off a hub, reads the local cell capacity gives every product: its pause holds the next start, and its other clients keep its figures out", async () => {
    const paused = { ...LOCAL, pause: { strength: "now" as const, at: "2026-12-21T09:00:00.000Z", by: "Sam", sinceJoin: false } };
    const a = await read({ cell: paused, qp: product({ roomHold: null }) });
    expect(a.next).toEqual({ ref: "AFK-1", hold: { kind: "paused", line: "Local cell is paused (now)" } });
    expect(a.room).toMatchObject({ cell: "Local cell" });
    expect(a.room!.figures).toBeUndefined();
    expect((await read({ cell: LOCAL, shared: false })).room!.figures).toBeDefined();
  });

  it("gives the same cell's queue count where it serves acme alone", async () => {
    const a = await read({ shared: false, qp: product({ roomHold: { cellId: "cell-1", cell: "Shared cell", ahead: 4 } }) });
    expect(a.next!.hold!.line).toBe("waiting for room in Shared cell, 4 ahead");
  });

  it("cuts nothing for afk's own sessions", async () => {
    const a = await read({ qp: product({ accountAtLimit: true }), parked: [todo("AFK-70")] as DueRest[], stands: { "id-AFK-70": { kind: "hold", hold: { kind: "never", why: "no node of globex-gpu's pool can hold it" } } } }, AFK_OWN);
    expect(a.next!.hold!.line).toContain("Max-1");
    expect(a.parked[0].line).toContain("globex-gpu");
    expect(a.room!.placed.map((p) => p.session)).toContain("AFK-globex-role");
    expect(a.room!.figures).toBeDefined();
  });
});
