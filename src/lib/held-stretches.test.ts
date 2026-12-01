import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPool } from "@/lib/store/bound/pools";
import { connection } from "@/lib/store/bound/connection";
import { createProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { setPace } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { recordSpend } from "@/lib/store/bound/spend";
import { latestSweepHolds, recordSweepHold, sweepHoldsBetween } from "@/lib/store/bound/sweep-holds";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "./domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { setLocalCeiling } from "./capacity";
import { forgetSweepHolds, heldChanges, heldStretches, killSwitchChanges, sweepFailedChanges, type SweepHold, type TickHold } from "./held-stretches";
import { queue } from "./order-testing";
import { invalidatePaceSpend } from "./pace-read";
import { sweep, sweepOnce, type SweepWorld } from "./ready-sweep";
import { preparedBoard } from "./store/prepared-state";

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A scripted world, as the sweep's own suite has it: a start puts its todo on Activity and writes a Do row. */
function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      return row.id;
    },
    reviveRest: async () => null,
  };
  return w;
}

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  forgetSweepHolds();
  await setLocalCeiling(4);
});

describe("the record of held stretches (AFK-5364), over the real sweep", () => {
  it("reads a day held by pace, then the meter guard, then cell slots, back as one stretch each, written once per change", async () => {
    // A product of a client whose one subscription the meter guard reads, with a pace of $20 a day.
    const n = Math.random();
    const client = await createClient(`Held ${n}`);
    const account = await createAccount(`Held ${n}`, `/tokens/held-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Held ${n}`, { clientId: client.id });
    const inThreeDays = () => iso(Date.now() + 3 * 24 * HOUR);
    const week = async (utilization: number) => {
      await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization });
      await recordLimitReading({ accountId: "default", window: "seven_day", resetsAt: inThreeDays(), utilization: 0.1 });
    };
    await week(0.1);
    await setPace(product.id, 20);
    const done = await createTodo(product.id, "done", BY_HUMAN);
    const next = await createTodo(product.id, "next", BY_HUMAN);
    await queue([next.id]);
    const s = await createSession("todo", done.id, "Do", "do");
    await recordSpend({ source: "session", costUsd: 140, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    const w = world();
    const t0 = Date.now();

    // 00:00 and 01:00: the last seven days spent a week at the pace.
    await sweep(w, t0);
    await sweep(w, t0 + HOUR);
    // 02:00 and 03:00: the pace lifted, and the subscription rose 70 points: its room won't last until its week resets.
    await setPace(product.id, null);
    invalidatePaceSpend();
    await week(0.8);
    await sweep(w, t0 + 2 * HOUR);
    await sweep(w, t0 + 3 * HOUR);
    // 04:00: the week caught up, and the cell has no slot.
    await week(0.1);
    await setLocalCeiling(0);
    await sweep(w, t0 + 4 * HOUR);
    // 05:00: a slot, and the Do starts.
    await setLocalCeiling(4);
    await sweep(w, t0 + 5 * HOUR);
    // 06:00: nothing left ready writes nothing more.
    await sweep(w, t0 + 6 * HOUR);

    const from = iso(t0 - HOUR);
    const to = iso(t0 + 7 * HOUR);
    const rows = await sweepHoldsBetween(from, to, product.id);
    // One row per change, never one per tick.
    expect(rows.map((r) => [r.at, r.hold, r.ended])).toEqual([
      [iso(t0), "pace", null],
      [iso(t0 + 2 * HOUR), "meter", null],
      [iso(t0 + 4 * HOUR), "slots", null],
      [iso(t0 + 5 * HOUR), null, "started"],
    ]);
    expect(heldStretches(rows, from, to)).toEqual([
      expect.objectContaining({ hold: "pace", ref: next.ref, from: iso(t0), until: iso(t0 + 2 * HOUR), hours: 2, endedBy: null, line: expect.stringContaining("a week at $20 a day") }),
      expect.objectContaining({ hold: "meter", ref: next.ref, from: iso(t0 + 2 * HOUR), until: iso(t0 + 4 * HOUR), hours: 2, line: expect.stringContaining(`${client.name}'s subscription would run low`) }),
      expect.objectContaining({ hold: "slots", ref: null, from: iso(t0 + 4 * HOUR), until: iso(t0 + 5 * HOUR), hours: 1, endedBy: "started" }),
    ]);
    // A window that starts inside a stretch reads it from the window's start.
    const mid = iso(t0 + 3 * HOUR);
    expect(heldStretches(await sweepHoldsBetween(mid, to, product.id), mid, to).map((s) => [s.hold, s.from])).toEqual([
      ["meter", mid],
      ["slots", iso(t0 + 4 * HOUR)],
    ]);
  });

  it("ends a stretch when no work is left ready, and a restart carries on from the record", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    await setPace(product.id, 1);
    const todo = await createTodo(product.id, "held", BY_HUMAN);
    await queue([todo.id]);
    const s = await createSession("todo", todo.id, "Do", "do");
    await recordSpend({ source: "session", costUsd: 10, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    const w = world();
    const t0 = Date.now();
    await sweep(w, t0);
    // A restart forgets the memo; the record says the stretch is open, so the same hold writes nothing.
    forgetSweepHolds();
    await sweep(w, t0 + HOUR);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await sweep(w, t0 + 2 * HOUR);
    const rows = await sweepHoldsBetween(iso(t0 - HOUR), iso(t0 + 3 * HOUR), product.id);
    expect(rows.map((r) => [r.hold, r.ended])).toEqual([
      ["pace", null],
      [null, "none-ready"],
    ]);
  });
});

describe("a tick whose sweep throws (AFK-7148)", () => {
  it("turns the open stretch to sweep-failed while it throws, and back to the hold it meets once a tick runs through", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const todo = await createTodo(product.id, "held", BY_HUMAN);
    await queue([todo.id]);
    await setLocalCeiling(0);
    const w = world();
    const broken: SweepWorld = {
      ...w,
      liveSessions: () => {
        throw new Error("the store went away\nat a stack line");
      },
    };
    const t0 = Date.now();
    await sweepOnce(w, t0);
    await sweepOnce(broken, t0 + HOUR);
    // Still failing writes nothing more.
    await sweepOnce(broken, t0 + 2 * HOUR);
    await sweepOnce(w, t0 + 3 * HOUR);
    await setLocalCeiling(4);
    await sweepOnce(w, t0 + 4 * HOUR);
    const from = iso(t0 - HOUR);
    const to = iso(t0 + 5 * HOUR);
    const rows = await sweepHoldsBetween(from, to, product.id);
    expect(rows.map((r) => [r.at, r.hold, r.ended])).toEqual([
      [iso(t0), "slots", null],
      [iso(t0 + HOUR), "sweep-failed", null],
      [iso(t0 + 3 * HOUR), "slots", null],
      [iso(t0 + 4 * HOUR), null, "started"],
    ]);
    expect(heldStretches(rows, from, to)[1]).toMatchObject({
      hold: "sweep-failed",
      line: "the ready sweep failed: the store went away",
      hours: 2,
    });
  });
});

describe("the store's order of held rows (AFK-5364)", () => {
  it("reads rows at one instant in the order they were written, and writes nothing for a product deleted", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const at = "2026-11-17T10:00:00.000Z";
    const holds = ["pace", "meter", "slots", "cell", "untried", "threw"];
    for (const hold of holds) await recordSweepHold({ productId: product.id, at, release: null, hold, line: hold, ref: null, waiting: 1, ended: null });
    await recordSweepHold({ productId: product.id, at, release: null, hold: null, line: null, ref: null, waiting: 1, ended: "started" });
    const rows = await sweepHoldsBetween("2026-11-17T09:00:00.000Z", "2026-11-17T11:00:00.000Z", product.id);
    expect(rows.map((r) => r.hold ?? r.ended)).toEqual([...holds, "started"]);
    expect((await latestSweepHolds()).find((r) => r.productId === product.id)).toMatchObject({ hold: null, ended: "started" });

    await connection.db.prepare("DELETE FROM products WHERE id = ?").run(product.id);
    await recordSweepHold({ productId: product.id, at, release: null, hold: "pace", line: "pace", ref: null, waiting: 1, ended: null });
    expect(await sweepHoldsBetween("2026-11-17T09:00:00.000Z", "2026-11-17T11:00:00.000Z", product.id)).toEqual([]);
  });
});

describe("what a tick writes (AFK-5364)", () => {
  const at = "2026-11-17T10:00:00.000Z";
  const row = (productId: string, hold: string | null): SweepHold => ({
    productId,
    at: "2026-11-17T09:00:00.000Z",
    release: null,
    hold,
    line: hold ? `held by ${hold}` : null,
    ref: null,
    waiting: 1,
    ended: hold ? null : "started",
  });
  const held = (hold: string, line = `held by ${hold}`): TickHold => ({ started: false, waiting: 2, hold, line, ref: "AFK-1" });

  it("writes a row where the kind changes, none where it stands, and ends a stretch at a start or with nothing ready, an archived product's included", () => {
    const last = new Map([
      ["same", row("same", "pace")],
      ["moved", row("moved", "pace")],
      ["started", row("started", "cell")],
      ["drained", row("drained", "meter")],
      ["archived", row("archived", "meter")],
      ["closed", row("closed", null)],
    ]);
    const tick = new Map<string, TickHold>([
      ["same", held("pace", "the line moved")],
      ["moved", held("meter")],
      ["started", { started: true, waiting: 3 }],
      ["closed", { started: true, waiting: 1 }],
      ["fresh", held("slots")],
    ]);
    // `archived` is out of the orders, as an archived product is: nothing of it is ready, so its stretch ends.
    const rows = heldChanges(last, tick, at, "r1");
    expect(rows.map((r) => [r.productId, r.hold, r.ended, r.waiting])).toEqual([
      ["moved", "meter", null, 2],
      ["started", null, "started", 3],
      ["fresh", "slots", null, 2],
      ["drained", null, "none-ready", 0],
      ["archived", null, "none-ready", 0],
    ]);
    expect(rows.every((r) => r.at === at && r.release === "r1")).toBe(true);
  });

  it("turns each open stretch to the kill switch, and leaves closed ones be", () => {
    const last = new Map([
      ["open", row("open", "pace")],
      ["already", row("already", "kill-switch")],
      ["closed", row("closed", null)],
    ]);
    expect(killSwitchChanges(last, at, null).map((r) => [r.productId, r.hold, r.at])).toEqual([["open", "kill-switch", at]]);
  });

  it("turns each open stretch to sweep-failed with the error's first line, and leaves closed and already-failed ones be", () => {
    const last = new Map([
      ["open", row("open", "meter")],
      ["already", row("already", "sweep-failed")],
      ["closed", row("closed", null)],
    ]);
    expect(sweepFailedChanges(last, at, "r1", new Error("boom\nstack")).map((r) => [r.productId, r.hold, r.line, r.at, r.release])).toEqual([
      ["open", "sweep-failed", "the ready sweep failed: boom", at, "r1"],
    ]);
    expect(sweepFailedChanges(last, at, null, "")[0].line).toBe("the ready sweep failed");
  });

  it("reads a stretch still open at the window's end to the end, with nothing ending it", () => {
    const rows = [{ ...row("p", "cell"), at: "2026-11-17T09:00:00.000Z" }];
    expect(heldStretches(rows, "2026-11-17T00:00:00.000Z", "2026-11-17T12:00:00.000Z")).toEqual([
      expect.objectContaining({ hold: "cell", from: "2026-11-17T09:00:00.000Z", until: "2026-11-17T12:00:00.000Z", hours: 3, endedBy: null }),
    ]);
  });
});
