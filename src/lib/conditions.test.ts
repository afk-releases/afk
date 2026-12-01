import { describe, expect, it, vi } from "vitest";
import { TODO_AWAIT_KINDS } from "./domain/activity";
import { BY_HUMAN, type ListedTodo, type TodoAwait, type TodoWait, BY_PLATFORM } from "./domain/todos";
import type { HarnessTool, TextTool } from "./harness-tool";
import type { ParkFacts } from "./park-stuck-types";

/**
 * The kinds a Backlog todo and a parked Do share (AFK-2556): each is one
 * record in `CONDITIONS`, so the await sweep and the park sweep meet it
 * alike, `stuckWait` and `stuckPark` judge it alike, and `WAIT_KINDS` marks
 * the same person's act. Every shared kind is run through both holders.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-conditions-"));
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { CONDITIONS } = await import("./awaits");
const { conditionOf, isCondition, liveConditionSql } = await import("./live-condition");
const { openConnection } = await import("./store/index");
const { TEST_DB } = await import("./store/test-store");
const { deliveryWaitOf } = await import("./target-holds");
const { sweepAwaits } = await import("./await-sweep");
const { parkSweep } = await import("./park-sweep");
const { stuckPark, stuckWait } = await import("./delivery-lead");
const { WAIT_KINDS } = await import("./wait-kinds");
const { productTools } = await import("./harness-mcp");
const { conditionWorld } = await import("./condition-world.fixture");

const C = "0123456789abcdef0123456789abcdef01234567";
const SET = "2026-10-01T09:00:00.000Z";

/** One wait of each shared kind, as a Backlog todo carries it. */
const WAITS: { [K in (typeof TODO_AWAIT_KINDS)[number]]: Extract<TodoAwait, { kind: K }> } = {
  install: { kind: "install", commit: C },
  colima_restart: { kind: "colima_restart", after: SET },
  check: { kind: "check", check: { kind: "key_vault_secret", vault: "kv-shop", secret: "stripe-key" } },
  written: { kind: "written", condition: "the vendor answers" },
  delivery: { kind: "delivery", target: "stg", repo: "app", commit: C },
  occurrence: { kind: "occurrence", occurrence: { on: "export" }, after: SET },
};

/** Every parked wait a Do may hold, none included, and a parked delivery on a target the awaits don't name. */
const PARKED_WAITS: (TodoWait | null)[] = [
  null,
  ...TODO_AWAIT_KINDS.map((k): TodoWait => (k === "delivery" ? { kind: "delivery", target: "prd", repo: "app", commit: C } : (WAITS[k] as TodoWait))),
  { kind: "todo", todoId: "t", ref: "AFK-1" },
  { kind: "verify", verificationId: "v", repo: "app", branch: "b", round: 1 },
  { kind: "landing", landingId: "l", repo: "app", branch: "b" },
];
/** Every Backlog await, none included. */
const AWAITS_ALL: (TodoAwait | null)[] = [null, ...TODO_AWAIT_KINDS.map((k) => WAITS[k])];

/** Every pairing of a parked wait, met or not, and a Backlog await. */
function* everyPairing() {
  for (const waitOn of PARKED_WAITS) {
    for (const waitMetAt of [null, SET]) {
      for (const awaits of AWAITS_ALL) yield { id: "t1", ref: "AFK-9", title: "T", waitOn, waitMetAt, awaits };
    }
  }
}

/** A world where every shared kind has happened: afk carries the commit, the check passes, the target carries it. */
const happened = conditionWorld({
  runningCommit: async () => C,
  carries: async () => true,
  delivered: async () => ({ version: C }),
  check: async () => ({ passed: true }),
  occurred: async () => "an export came",
});

/** A parked Do with nothing out and nothing gone, its wait set at `waitSetAt`. */
function parkFacts(waitSetAt: string): ParkFacts {
  return { live: false, out: { heldFor: [], untold: 0 }, restSince: null, waitSetAt, deliveryGone: null, healthNever: null, originGone: null, installNever: null, rolesOn: [], guardrailOwed: false };
}

function parkWorld(conditions = conditionWorld()) {
  return {
    liveTodoIds: async () => new Set<string>(),
    healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
    healthCarries: async () => false,
    conditions,
    surface: async () => true,
    nudge: () => {},
    deliverHeld: () => {},
  };
}

async function product() {
  return await db.createProduct(`conditions ${Math.random().toString(36).slice(2)}`);
}

/** A Backlog todo waiting on `wait`, and a Do on another todo parked on the same. */
async function bothHolders(wait: TodoAwait) {
  const p = await product();
  const backlog = (await db.setTodoAwait(BY_PLATFORM, (await db.createTodo(p.id, "Backlog", BY_HUMAN)).id, wait))!;
  const parked = await db.createTodo(p.id, "Parked", BY_HUMAN);
  await db.setTodoOnActivity(BY_PLATFORM, parked.id, true);
  const row = await db.createSession("todo", parked.id, "Do", "do");
  await db.appendSessionEvent(row.id, "session_ended", { by: "finished" });
  await db.setTodoWait(BY_PLATFORM, parked.id, { on: wait as TodoWait, why: "the world" });
  return { backlog, parked: (await db.getTodo(parked.id))! };
}

describe("a shared wait kind's one record", () => {
  for (const kind of TODO_AWAIT_KINDS) {
    it(`meets ${kind} alike on a Backlog todo and a parked Do`, async () => {
      const { backlog, parked } = await bothHolders(WAITS[kind]);
      const meets = CONDITIONS[kind].met !== null;

      // Not happened: neither holder moves. Colima's restart can no longer happen, so both meet it at once (AFK-2282).
      const atOnce = kind === "colima_restart";
      expect((await sweepAwaits({ ...conditionWorld(), lifted: () => {} })).includes(backlog.ref)).toBe(atOnce);
      expect((await parkSweep(parkWorld())).met.includes(parked.id)).toBe(atOnce);
      if (atOnce) return;

      // Happened: both move, or neither where nothing meets the kind by itself.
      expect((await sweepAwaits({ ...happened, lifted: () => {} })).includes(backlog.ref)).toBe(meets);
      expect((await parkSweep(parkWorld(happened))).met.includes(parked.id)).toBe(meets);
    });

    it(`judges ${kind} stuck alike on both holders, and marks the same person's act`, () => {
      const now = new Date("2026-10-20T12:00:00Z");
      const parkedJudge = (setAt: string, recheckOn?: string) => {
        const facts = parkFacts(setAt);
        const waitOn = { ...WAITS[kind], ...(recheckOn ? { recheckOn } : {}) } as TodoWait;
        return stuckPark({ restAt: null, waitMetAt: null, waitOn }, facts, false, now);
      };
      const backlogJudge = (setAt: string, recheckOn?: string) =>
        stuckWait({ awaits: WAITS[kind], awaitSetAt: setAt, awaitRecheckOn: recheckOn ?? null, createdAt: setAt } as ListedTodo, now);

      const notByAge = Boolean(CONDITIONS[kind].parkedNotByAge);
      for (const setAt of ["2026-10-18T12:00:00.000Z", "2026-10-09T12:00:00.000Z"]) {
        expect(parkedJudge(setAt)?.why ?? null).toBe(notByAge ? null : backlogJudge(setAt));
      }
      // A re-check date counts the same on both, `parkedNotByAge` or not. A parked delivery can't carry one, so it is left out.
      if (kind !== "delivery") {
        expect(parkedJudge(SET, "2026-10-19")?.why).toBe(backlogJudge(SET, "2026-10-19"));
        expect(parkedJudge(SET, "2026-10-21")).toBeNull();
        expect(backlogJudge(SET, "2026-10-21")).toBeNull();
      }
      if (!notByAge) expect(parkedJudge("2026-10-09T12:00:00.000Z")?.personsAct).toBe(CONDITIONS[kind].personsAct);
      expect(Boolean(WAIT_KINDS[kind].personsAct)).toBe(CONDITIONS[kind].personsAct);
    });
  }
});

describe("conditionOf, a todo's one live condition", () => {
  it("reads a parked Do's unmet wait first, else the Backlog wait, else none", () => {
    const parked = { kind: "delivery", target: "prd", repo: "app", commit: C } as const;
    const awaits = WAITS.delivery;
    expect(conditionOf({ awaits, waitOn: parked, waitMetAt: null })).toEqual({ how: "parked", wait: parked, recheckOn: null });
    expect(conditionOf({ awaits, awaitRecheckOn: "2026-11-01", waitOn: parked, waitMetAt: SET })).toEqual({ how: "waits", wait: awaits, recheckOn: "2026-11-01" });
    expect(conditionOf({ awaits: null, waitOn: { kind: "written", condition: "x", recheckOn: "2026-11-02" } })).toEqual({
      how: "parked",
      wait: { kind: "written", condition: "x", recheckOn: "2026-11-02" },
      recheckOn: "2026-11-02",
    });
    // A wait of a kind the Backlog doesn't share is no condition: the Backlog wait, if any, is.
    expect(conditionOf({ awaits, waitOn: { kind: "todo", todoId: "t", ref: "AFK-1" } })?.how).toBe("waits");
    expect(conditionOf({ awaits: null, waitOn: { kind: "todo", todoId: "t", ref: "AFK-1" } })).toBeNull();
  });

  it("tests the same shared kinds CONDITIONS holds a record for", () => {
    expect(Object.keys(CONDITIONS).sort()).toEqual([...TODO_AWAIT_KINDS].sort());
    for (const kind of TODO_AWAIT_KINDS) expect(isCondition(kind)).toBe(true);
    for (const kind of ["todo", "session", "health", "verify", "landing"]) expect(isCondition(kind)).toBe(false);
  });

  // AFK-2599: deliveryWaitOf, which target-holds and proposed-deliveries read, is conditionOf narrowed to a delivery.
  it("picks the same wait as deliveryWaitOf for every pairing of a parked wait and a Backlog await", () => {
    let pairings = 0;
    for (const t of everyPairing()) {
      const condition = conditionOf(t);
      const narrowed = condition?.wait.kind === "delivery" ? { how: condition.how, wait: condition.wait } : null;
      expect(deliveryWaitOf(t), JSON.stringify(t)).toEqual(narrowed);
      pairings++;
    }
    expect(pairings).toBe(PARKED_WAITS.length * 2 * AWAITS_ALL.length);
  });

  // AFK-2611: the fix pane and the loop graph read conditionOf's rule as SQL, held to it here on the store's own engine.
  it("picks conditionOf's wait in SQL for every pairing, on the store's engine", async () => {
    const { db: pg } = openConnection(TEST_DB);
    const { parked, wait } = liveConditionSql("t");
    let pairings = 0;
    for (const t of everyPairing()) {
      const row = (await pg
        .prepare(`SELECT ${wait} AS wait, ${parked} AS parked FROM (SELECT ?::jsonb AS wait_on, ?::timestamptz AS wait_met_at, ?::jsonb AS awaits) t`)
        .get(t.waitOn ? JSON.stringify(t.waitOn) : null, t.waitMetAt, t.awaits ? JSON.stringify(t.awaits) : null)) as { wait: TodoAwait | string | null; parked: boolean | null };
      // The driver hands a computed jsonb back as its text.
      const live = typeof row.wait === "string" ? (JSON.parse(row.wait) as TodoAwait) : row.wait;
      const condition = conditionOf(t);
      const read = live ? { how: row.parked ? "parked" : "waits", wait: live } : null;
      expect(read, JSON.stringify(t)).toEqual(condition && { how: condition.how, wait: condition.wait });
      pairings++;
    }
    expect(pairings).toBe(PARKED_WAITS.length * 2 * AWAITS_ALL.length);
  });

  it("reads no delivery wait where a parked Do's unmet wait of another shared kind stands beside a Backlog delivery await", () => {
    for (const kind of TODO_AWAIT_KINDS.filter((k) => k !== "delivery")) {
      const t = { id: "t1", ref: "AFK-9", title: "T", waitOn: WAITS[kind] as TodoWait, waitMetAt: null, awaits: WAITS.delivery };
      expect(conditionOf(t)?.wait.kind).toBe(kind);
      expect(deliveryWaitOf(t)).toBeNull();
    }
    // A parked verify or landing wait is no condition, so the Backlog delivery await is the live one for both.
    for (const waitOn of [
      { kind: "verify", verificationId: "v", repo: "app", branch: "b", round: 1 },
      { kind: "landing", landingId: "l", repo: "app", branch: "b" },
    ] as TodoWait[]) {
      const t = { id: "t1", ref: "AFK-9", title: "T", waitOn, waitMetAt: null, awaits: WAITS.delivery };
      expect(conditionOf(t)).toEqual({ how: "waits", wait: WAITS.delivery, recheckOn: null });
      expect(deliveryWaitOf(t)).toEqual({ how: "waits", wait: WAITS.delivery });
    }
  });

  // Neither write lets both stand, which is why one condition is the whole answer.
  it("never meets both: update_todo refuses a wait on a todo whose Do is parked, and a Start clears a Backlog wait", async () => {
    const p = await product();
    const { parked } = await bothHolders(WAITS.install);
    const caller = await db.createTodo(p.id, "Caller", BY_HUMAN);
    const row = await db.createSession("todo", caller.id, "Do", "do");
    const tools: HarnessTool[] = await productTools(parked.productId, row.id, caller.id, {
      hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true as const },
    });
    const updateTodo = tools.find((t) => t.name === "update_todo") as TextTool;
    await expect(
      Promise.resolve().then(() => updateTodo.run({ todo_id: parked.ref, wait: { install: C } } as never)),
    ).rejects.toThrow(/Do is waiting on an event/);
    expect((await db.getTodo(parked.id))!.awaits).toBeNull();

    const waiting = (await db.setTodoAwait(BY_PLATFORM, (await db.createTodo(p.id, "Waiting", BY_HUMAN)).id, WAITS.install))!;
    expect((await db.setTodoOnActivity(BY_PLATFORM, waiting.id, true))!.awaits).toBeNull();
  });
});
