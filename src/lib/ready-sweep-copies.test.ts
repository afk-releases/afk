import { BY_PLATFORM } from "./domain/todos";
import { describe, expect, it, vi } from "vitest";
import type { SessionStatus } from "./domain/sessions";
import type { SweepWorld } from "./ready-sweep";

/**
 * The incident stamp's memo (AFK-3995) is shared by every copy of
 * `ready-sweep.ts`: the clock's bundle and the routes' each run one, and a
 * route's tick (`tick`, `nudgeTick`) sweeps from its own. Loading the module
 * twice under `vi.resetModules` is what those copies are, over one store.
 */
async function copy() {
  vi.resetModules();
  const sweep = await import("./ready-sweep");
  const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
  const log = (await import("./log")).log;
  const capacity = await import("./capacity");
  return { sweep, db, log, capacity };
}

/** A scripted world, as `ready-sweep.test.ts`'s: a start puts the todo on Activity and live. */
function worldOf(db: Awaited<ReturnType<typeof copy>>["db"], live: { id: string; status: SessionStatus }[]): SweepWorld {
  return {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async (todoId) => {
      await db.setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await db.createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
    },
    reviveRest: async () => "not this file's",
  };
}

describe("the incident stamp across copies of the sweep (AFK-3995)", () => {
  it("shares one memo, so each copy sees the other's stamp as its own", async () => {
    const a = await copy();
    const { BY_HUMAN } = await import("./domain/todos");
    const product = await a.db.createProduct(`Copies ${Math.random()}`);
    const busy = await a.db.createTodo(product.id, "busy", BY_HUMAN);
    const incident = await a.db.createTodo(product.id, "incident", BY_HUMAN);
    await a.db.setTodoIncident(BY_PLATFORM, incident.id, "prd is down");
    const live: { id: string; status: SessionStatus }[] = [];
    await a.db.setTodoOnActivity(BY_PLATFORM, busy.id, true);
    live.push({ id: (await a.db.createSession("todo", busy.id, "hand", "do")).id, status: "running" });
    await a.capacity.setLocalCeiling(1);

    // The clock's copy stamps the full cell.
    await a.sweep.sweep(worldOf(a.db, live));
    const full = (await a.db.incidentWaitOf(incident.id))!;
    expect(full).toMatchObject({ kind: "slots", line: expect.stringContaining("Do slots are in use") });

    // A route's copy, its first pass, meets the same reason: it writes nothing.
    const b = await copy();
    const info = vi.spyOn(b.log, "info");
    await b.sweep.sweep(worldOf(b.db, live));
    expect(info.mock.calls.filter(([, line]) => String(line).includes(incident.ref))).toEqual([]);
    expect(await b.db.incidentWaitOf(incident.id)).toEqual(full);

    // The route's copy writes another reason; back on the first, the clock's copy writes it again.
    await b.capacity.setLocalCeiling(0);
    await b.sweep.sweep(worldOf(b.db, live));
    expect((await b.db.incidentWaitOf(incident.id))!.line).toMatch(/its ceiling is 0/);
    await a.capacity.setLocalCeiling(1);
    await a.sweep.sweep(worldOf(a.db, live));
    expect((await a.db.incidentWaitOf(incident.id))!.line).toBe(full.line);

    // Unmarked, the reason lapses: the route's copy clears the stamp the clock's wrote.
    await b.db.setTodoIncident(BY_PLATFORM, incident.id, null);
    await b.sweep.sweep(worldOf(b.db, live));
    await b.db.setTodoIncident(BY_PLATFORM, incident.id, "prd is down again");
    expect(await b.db.incidentWaitOf(incident.id)).toBeNull();
    info.mockRestore();
  });
});

describe("the held stretches' memo across copies of the sweep (AFK-5364)", () => {
  it("shares one memo, so a route's copy writes no second row for the clock's change, and a forget in one is a re-read in the other", async () => {
    const a = await copy();
    const { BY_HUMAN } = await import("./domain/todos");
    const { queue } = await import("./order-testing");
    const holds = await import("./store/bound/sweep-holds");
    const product = await a.db.createProduct(`Held copies ${Math.random()}`);
    const todo = await a.db.createTodo(product.id, "held", BY_HUMAN);
    await queue([todo.id]);
    await a.capacity.setLocalCeiling(0);
    const live: { id: string; status: SessionStatus }[] = [];
    const t0 = Date.now();
    const rows = async () =>
      (await holds.sweepHoldsBetween(new Date(t0 - 3_600_000).toISOString(), new Date(t0 + 4 * 3_600_000).toISOString(), product.id)).map((r) => r.hold ?? r.ended);

    // The clock's copy sees the cell with no slot, and opens the stretch.
    await a.sweep.sweep(worldOf(a.db, live), t0);
    expect(await rows()).toEqual(["slots"]);

    // A route's copy, its first pass, meets the same hold: it writes nothing.
    const b = await copy();
    await b.sweep.sweep(worldOf(b.db, live), t0 + 3_600_000);
    expect(await rows()).toEqual(["slots"]);

    // The record moves behind both; a forget in the route's copy makes the clock's read it again.
    await holds.recordSweepHold({ productId: product.id, at: new Date(t0 + 1.5 * 3_600_000).toISOString(), release: null, hold: null, line: null, ref: null, waiting: 1, ended: "none-ready" });
    (await import("./held-stretches")).forgetSweepHolds();
    await a.sweep.sweep(worldOf(a.db, live), t0 + 2 * 3_600_000);
    expect(await rows()).toEqual(["slots", "none-ready", "slots"]);
    await a.capacity.setLocalCeiling(4);
  });
});

describe("the queue's survey across copies of the sweep (AFK-1806)", () => {
  it("is shared before the first tick: a route's copy asking while the clock's survey is on its way gets the same answer", async () => {
    const kept = globalThis as unknown as { __afkQueueStatus?: unknown; __afkQueueSurvey?: unknown; __afkQueueSurveyed?: unknown };
    delete kept.__afkQueueStatus;
    delete kept.__afkQueueSurvey;
    delete kept.__afkQueueSurveyed;
    vi.resetModules();
    const clock = await import("./ready-sweep");
    vi.resetModules();
    const route = await import("./ready-sweep");
    expect(route.currentQueueStatus).not.toBe(clock.currentQueueStatus);
    const [first, second] = await Promise.all([clock.currentQueueStatus(), route.currentQueueStatus()]);
    expect(second).toBe(first);
    expect(kept.__afkQueueSurvey).toBeUndefined();
  });
});

// AFK-9482. Before the first tick a survey's answer is kept, so a new
// leader's looks meanwhile don't each survey the board again; only one
// begun since this process took the lease, never a standby's pre-warm.
describe("the queue's survey kept before the first tick (AFK-9482)", () => {
  const kept = globalThis as unknown as { __afkQueueStatus?: unknown; __afkQueueSurvey?: unknown; __afkQueueSurveyed?: { at: number; status: unknown } };
  const g = globalThis as unknown as { __afkLeadership?: unknown };

  async function fresh(since: number | null | "off") {
    delete kept.__afkQueueStatus;
    delete kept.__afkQueueSurvey;
    delete kept.__afkQueueSurveyed;
    if (since === "off") delete g.__afkLeadership;
    else g.__afkLeadership = { leading: () => since !== null, serving: () => since !== null, since: () => since };
    const c = await copy();
    const live = await import("./live");
    const statements = await import("./store/connection");
    return { ...c, live, statements };
  }

  it("serves the survey it kept for the interval, where the lease is off", async () => {
    const { sweep, capacity } = await fresh("off");
    await capacity.setLocalCeiling(1);
    const first = await sweep.currentQueueStatus();
    expect(first.cells[0].ceiling).toBe(1);
    await capacity.setLocalCeiling(3);
    // Inside the interval: the kept answer, surveying nothing.
    expect(await sweep.currentQueueStatus()).toBe(first);
    expect(kept.__afkQueueSurvey).toBeUndefined();
    await capacity.setLocalCeiling(4);
    delete g.__afkLeadership;
  });

  it("serves a survey begun since the lease, and past the interval refreshes it behind the look, nudging where it moved", async () => {
    const { sweep, capacity, live } = await fresh(Date.now() - 60_000);
    await capacity.setLocalCeiling(1);
    const first = await sweep.currentQueueStatus();
    await capacity.setLocalCeiling(3);
    expect(await sweep.currentQueueStatus()).toBe(first);

    // Past the interval: the look is answered with what was kept while one survey runs behind it.
    kept.__afkQueueSurveyed!.at -= sweep.READY_SWEEP_MS;
    const before = live.changeCount();
    expect(await sweep.currentQueueStatus()).toBe(first);
    const behind = kept.__afkQueueSurvey as Promise<unknown>;
    expect(behind).toBeDefined();
    // A second look meanwhile shares it rather than starting another.
    expect(await sweep.currentQueueStatus()).toBe(first);
    expect(kept.__afkQueueSurvey).toBe(behind);
    await behind;
    expect((await sweep.currentQueueStatus()).cells[0].ceiling).toBe(3);
    expect(live.changeCount()).toBeGreaterThan(before);

    // A tick's kept queue wins once there is one.
    await sweep.tick();
    await capacity.setLocalCeiling(5);
    kept.__afkQueueSurveyed!.at -= sweep.READY_SWEEP_MS;
    expect((await sweep.currentQueueStatus()).cells[0].ceiling).toBe(3);
    await capacity.setLocalCeiling(4);
    delete g.__afkLeadership;
  });

  it("never serves a survey begun before this process took the lease: a standby's pre-warm surveys again", async () => {
    const { sweep, capacity } = await fresh(null);
    await capacity.setLocalCeiling(1);
    // As a standby, nothing is kept to serve.
    const standby = await sweep.currentQueueStatus();
    expect(standby.cells[0].ceiling).toBe(1);
    await capacity.setLocalCeiling(3);
    expect((await sweep.currentQueueStatus()).cells[0].ceiling).toBe(3);

    // The lease taken after that survey began: it is still not served.
    const at = kept.__afkQueueSurveyed!.at;
    g.__afkLeadership = { leading: () => true, serving: () => true, since: () => at + 1 };
    await capacity.setLocalCeiling(2);
    expect((await sweep.currentQueueStatus()).cells[0].ceiling).toBe(2);
    await capacity.setLocalCeiling(4);
    delete g.__afkLeadership;
  });
});
