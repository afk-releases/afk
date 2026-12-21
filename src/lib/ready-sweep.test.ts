import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { credentialFault, REFUSED_CHECK_BASE_MS, refusedCheckBackoffMs, resetCredentialRechecksForTests } from "./credential-recheck";
import { resetReadingRefreshForTests } from "./reading-refresh";
import { liftEarlyReset } from "./early-reset";
import { createAccount, setAccountShare, defaultAccount, setAccountBudgets, markProviderStop, clearProviderStop, markCredentialUnreadable, markTokenRefused, markUsageLimit, clearUsageLimit, getAccount } from "@/lib/store/bound/accounts";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { todoAccountHold } from "./account-holds";
import { recordUpkeepScores } from "@/lib/store/bound/delivery-lead";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { answerDeferredQuestion, deferQuestion } from "@/lib/store/bound/deferred-questions";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, setTodoAccount, getTodo, listIncidentTodos, setTodoIced, setTodoIncident, setProductRole, setTodoOnActivity, setTodoRest, setTodoWait, markWaitMet, markAnswersDue, recordStartFailure, listStartFailedTodos, setTodoSurfacesOn, updateProduct, incidentWaitOf, stampIncidentWait, setProductStatus } from "@/lib/store/bound/products";
import { setUpkeepShare } from "@/lib/store/bound/roadmap";
import { createSession, markSessionLimited, clearSessionLimited, listLimitedSessions, recordSessionStatus } from "@/lib/store/bound/sessions";
import { SessionAccount } from "./session-accounts";
import { LIMITED_EVENT } from "./usage-limit";
import { deleteSetting, setSetting } from "@/lib/store/bound/settings";
import { recordSpend } from "@/lib/store/bound/spend";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { createVerification, startVerification, getVerification } from "@/lib/store/bound/verifications";
import { log } from "./log";
import { recordKillSwitch } from "./kill-switch";
import { holdWait } from "./incident-wait";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { alone, clearOrders, queue } from "./order-testing";
import { PENDING_LINE, REVIVE_HOLD_KEY, settleAfterCarry } from "./revive-hold";
import { preparedBoard } from "./store/prepared-state";
import { readOrders } from "./order-read";
import { productStartsOf } from "./order-starts";
import { placeTodo } from "./place";
import { queuedReasonFor, queuedReasons, retryHolds } from "./ready-sweep";
import { setSpendCeiling, spendCeilingFor } from "./spend-ceiling";
import { cardNextTry, startBackoffMs } from "./start-failure";
import { epicReadyPlan } from "./place-steps";

// A machine far past the old load line (AFK-9801): nothing in the sweep reads it.
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  const loadavg = () => [1e9, 1e9, 1e9];
  return { ...os, loadavg, default: { ...os, loadavg } };
});

/** Todos an exploration drew, in one epic: a row of the order, since an exploration's lone todos are upkeep (AFK-3591). */
async function inOneEpic(productId: string, todos: readonly { id: string }[], title = "Drawn"): Promise<void> {
  const epic = await createEpic({ productId, title });
  for (const t of todos) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
}
import { adoptionSettled, recordLostStarts, spareForAdoption } from "./session-boot-sweep";
import { ADOPT_DEAF_MS, routeHeard } from "./adoption-grace";
import { NO_PLACING, todoPlacingFor } from "./todo-maps";
import {
  globalStopFiredCount,
  queueStatus,
  sweep,
  type SweepWorld,
} from "./ready-sweep";
import {
  DEFAULT_CEILING,
  LOCAL_CELL_ID,
  localCeiling,
  localCell,
  pauseCell,
  resumeCell,
  setClientWeight,
  setLocalCeiling,
  type PauseActs,
} from "./capacity";
import { getLocalCell, setCellBudget } from "@/lib/store/bound/cells";
import { setPace } from "@/lib/store/bound/roadmap";
import { invalidatePaceSpend } from "./pace-read";
import { owedAnswers } from "./owed-answers";
import { peerMessages } from "./peer-messages";
import { sessionStarts } from "./session-starts";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { getProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, setSessionCliId } from "@/lib/store/bound/sessions";

/**
 * The ready sweep (AFK-241, AFK-253, AFK-256), against a scripted world: the live map
 * is a list this suite writes, and a start does what `startTodoSession` does
 * to the store — puts the todo on Activity and writes a Do row — without a CLI.
 */
function world() {
  const live: { id: string; status: SessionStatus; wokenByRoute?: boolean }[] = [];
  const started: string[] = [];
  const revived: string[] = [];
  /** Todos whose revive fails, and the reason it gives. */
  const refuseRevive = new Map<string, string>();
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      started.push((await getTodo(todoId))!.ref);
    },
    reviveRest: async (todoId) => {
      const refusal = refuseRevive.get(todoId);
      if (refusal) return refusal;
      await setTodoRest(BY_PLATFORM, todoId, null);
      const row = await createSession("todo", todoId, "Do", "do");
      live.push({ id: row.id, status: "running" });
      revived.push((await getTodo(todoId))!.ref);
      return null;
    },
  };
  /** A session on a todo that the sweep did not start. */
  const hand = async (todoId: string, mode: "do" | "chat" = "do", status: SessionStatus = "running") => {
    if (mode === "do") await setTodoOnActivity(BY_PLATFORM, todoId, true);
    const row = await createSession("todo", todoId, "hand", mode);
    live.push({ id: row.id, status });
    return row.id;
  };
  const end = (sessionId: string) => {
    live.find((s) => s.id === sessionId)!.status = "ended";
  };
  return { w, live, started, revived, refuseRevive, hand, end };
}

async function epicOf(n: number) {
  const product = await createProduct(`Sweep ${Math.random()}`);
  const epic = await createEpic({ productId: product.id, title: "Run", label: "Run" });
  // Filed first-to-last, so members[0] starts first (AFK-2910).
  const members: Awaited<ReturnType<typeof createTodo>>[] = [];
  for (let i = 0; i < n; i++) members.push(await createTodo(product.id, `m${i + 1}`, BY_HUMAN));
  for (const m of members) await setTodoEpic(BY_PLATFORM, m.id, epic.id);
  return { product, epic, members };
}

const refs = (todos: { ref: string }[]) => todos.map((t) => t.ref);

/** A product's starts as a todo's schedule reads them (`productStartsOf`): what it starts next, and the order by start. */
async function startsOf(productId: string) {
  const orders = await readOrders();
  return productStartsOf(orders.byProduct.get(productId)!, orders);
}

/** In its product's start sequence: what the Ready mark said before AFK-1184. */
async function queued(id: string): Promise<boolean> {
  const t = (await getTodo(id))!;
  return (await readOrders()).byProduct.get(t.productId)!.sequence.some((x) => x.id === id);
}

// The board as migrated, put back before each case (AFK-3332), so no case's
// todos, rests, incidents or settings reach the next one's sweep.
let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  // A working ceiling: the default holds the sweep, which the ceiling's own test reads.
  await setLocalCeiling(4);
});

/** What a pause does to the Dos running, recorded rather than done (AFK-1188). */
function pauseActs(liveIds: string[]) {
  const acts: string[] = [];
  const a: PauseActs = {
    liveDosIn: async () => liveIds,
    restAfterTurn: async (id) => void acts.push(`turn:${id}`),
    restNow: async (id) => void acts.push(`now:${id}`),
  };
  return { a, acts };
}

describe("a queued Verify (AFK-1746)", () => {
  it("takes the slot its Do gave back, ahead of new work, and holds it while it runs", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Verify ${Math.random()}`);
    const parked = await createTodo(product.id, "parked on its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    const v = await createVerification({
      productId: product.id,
      todoId: parked.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    await setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "verify", verificationId: v.id, repo: "app", branch: "b", round: 1 }, why: "its Verify" });
    const [b, a] = [await createTodo(product.id, "b", BY_HUMAN), await createTodo(product.id, "a", BY_HUMAN)];
    await queue([a.id, b.id]);
    const { w, started, live } = world();
    const verifying: string[] = [];
    w.startVerify = async (q) => {
      if (q.productId !== product.id) return "another case's";
      const row = await createSession("product", product.id, "Verify", "verify");
      await startVerification(q.id, row.id);
      live.push({ id: row.id, status: "running" });
      verifying.push(q.id);
      return null;
    };

    await sweep(w);
    expect(verifying).toEqual([v.id]);
    expect(started).toEqual([a.ref]);
    // Full: the Verify holds its slot, so nothing more starts.
    await sweep(w);
    expect(started).toEqual([a.ref]);
    expect((await getVerification(v.id))!.state).toBe("running");
  });

  it("lapses a round whose todo has closed, rather than leaving it queued for good (AFK-2010)", async () => {
    const product = await createProduct(`Verify ${Math.random()}`);
    const closed = await createTodo(product.id, "closed under its Verify", BY_HUMAN);
    const v = await createVerification({
      productId: product.id,
      todoId: closed.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    const { w } = world();
    const verifying: string[] = [];
    w.startVerify = async (q) => {
      verifying.push(q.id);
      return "not this case's to start";
    };

    await sweep(w);
    expect(verifying).not.toContain(v.id);
    expect(await getVerification(v.id)).toMatchObject({ state: "lapsed", note: "its todo closed before a Verify could start" });
  });
});

describe("the local cell's ceiling (AFK-1188)", () => {
  it("is seeded once from the global cap it replaces, then forgotten", async () => {
    // The cell this file's other cases use already exists, so the seed is
    // read by making it afresh.
    const held = (await getLocalCell())!;
    expect(held.kind).toBe("local");
    expect(DEFAULT_CEILING).toBe(0);
    await setCellBudget(held.id, 7);
    expect(await localCeiling()).toBe(7);
    await setSetting("do_session_cap", "3");
    // An existing cell ignores the old setting.
    expect(await localCeiling()).toBe(7);
  });

  it("floors at 0 and refuses what is not a whole number", async () => {
    expect(await setLocalCeiling(0)).toBe(0);
    await expect(async () => await setLocalCeiling(-1)).rejects.toThrow();
    await expect(async () => await setLocalCeiling(2.5)).rejects.toThrow();
    expect(await setLocalCeiling(2)).toBe(2);
    expect(await localCeiling()).toBe(2);
  });

  it("is what the sweep fills to, a hand-started Do counted against it", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Ceiling ${Math.random()}`);
    const running = await createTodo(product.id, "already running", BY_HUMAN);
    const [b, a] = [await createTodo(product.id, "b", BY_HUMAN), await createTodo(product.id, "a", BY_HUMAN)];
    await queue([a.id, b.id]);
    const { w, started, hand } = world();
    await hand(running.id);

    await sweep(w);
    expect(started).toEqual([a.ref]);
    expect((await queueStatus(w)).cells).toMatchObject([{ id: LOCAL_CELL_ID, kind: "local", ceiling: 2, live: 2, pause: null }]);
  });
});

describe("a paused cell (AFK-1188)", () => {
  it("starts nothing new at any strength, and Resume starts it at once", async () => {
    const product = await createProduct(`Paused ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    const { w, started } = world();
    const { a } = pauseActs([]);

    await pauseCell(LOCAL_CELL_ID, "todos", "Laurence", a);
    await sweep(w);
    expect(started).toEqual([]);
    const paused = (await queueStatus(w)).cells[0];
    expect(paused.pause).toMatchObject({ strength: "todos", by: "Laurence" });
    expect(paused.ceiling).toBe(4);

    await resumeCell(LOCAL_CELL_ID);
    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });

  it("holds a due rest on a restored board until the carry, leaving it due and saying why, and still starts new work (AFK-3342)", async () => {
    const product = await createProduct(`Restored rest ${Math.random()}`);
    const todo = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const fresh = await createTodo(product.id, "new", BY_HUMAN);
    await queue([fresh.id]);
    const { w, revived, started } = world();
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: new Date().toISOString(), why: "a test restore", pending: true, uncarried: [] }));
    try {
      await sweep(w);
      expect(revived).toEqual([]);
      expect(started).toEqual([fresh.ref]);
      // Still due, never demoted to a missed rest.
      expect((await getTodo(todo.id))!.restWhy).toBe("waiting");
      expect(await queuedReasonFor(todo, w)).toBe(PENDING_LINE);

      await settleAfterCarry({ complete: true, kept: [], uncarried: [] });
      await sweep(w);
      expect(revived).toEqual([todo.ref]);
    } finally {
      await deleteSetting(REVIVE_HOLD_KEY);
      await clearOrders();
    }
  });

  it("revives a due rest after running todos finish, and holds it at the stronger two until Resume", async () => {
    const product = await createProduct(`Paused rest ${Math.random()}`);
    const todo = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const { w, revived } = world();
    const { a } = pauseActs([]);

    await pauseCell(LOCAL_CELL_ID, "turn", null, a);
    await sweep(w);
    expect(revived).toEqual([]);
    expect(await queuedReasonFor(todo, w)).toBe(`${(await localCell())!.name} is paused`);

    await resumeCell(LOCAL_CELL_ID);
    await pauseCell(LOCAL_CELL_ID, "todos", null, a);
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("rests the Dos running after their turn, or now, and only ever rises", async () => {
    const { a, acts } = pauseActs(["s1", "s2"]);
    await pauseCell(LOCAL_CELL_ID, "todos", null, a);
    expect(acts).toEqual([]);
    await pauseCell(LOCAL_CELL_ID, "turn", null, a);
    expect(acts).toEqual(["turn:s1", "turn:s2"]);
    await expect(pauseCell(LOCAL_CELL_ID, "todos", null, a)).rejects.toThrow(/already paused after the current turn/);
    await expect(pauseCell(LOCAL_CELL_ID, "turn", null, a)).rejects.toThrow();
    await pauseCell(LOCAL_CELL_ID, "now", null, a);
    expect(acts).toEqual(["turn:s1", "turn:s2", "now:s1", "now:s2"]);
    // A raise keeps when it began and who began it.
    const cell = (await localCell())!;
    expect(cell.pause!.strength).toBe("now");
    // Resume leaves the ceiling as it was.
    await resumeCell(LOCAL_CELL_ID);
    expect((await localCell())!).toMatchObject({ pause: null, sessionBudget: 4 });
  });
});

describe("shares of a full cell (AFK-1188)", () => {
  async function clientWith(name: string, n: number) {
    const client = await createClient(`${name} ${Math.random()}`);
    const product = await createProduct(`${name} work ${Math.random()}`, { clientId: client.id });
    const todos = [];
    for (let i = 0; i < n; i++) todos.push(await createTodo(product.id, `${name} ${i}`, BY_HUMAN));
    return { client, product, todos };
  }

  it("split a full cell by the clients' weights, lending an unused share", async () => {
    await setLocalCeiling(4);
    const heavy = await clientWith("Heavy", 4);
    const light = await clientWith("Light", 4);
    const idle = await clientWith("Idle", 0);
    await setClientWeight(LOCAL_CELL_ID, heavy.client.id, 2);
    await setClientWeight(LOCAL_CELL_ID, light.client.id, 1);
    await setClientWeight(LOCAL_CELL_ID, idle.client.id, 1);
    // Light's work first in the order, so only the weights can put Heavy ahead.
    await queue([...light.todos.map((t) => t.id), ...heavy.todos.map((t) => t.id)]);
    const { w, started } = world();

    await sweep(w);
    // 2 : 1, with Idle's share lent: Heavy three, Light one.
    const ofHeavy = started.filter((r) => heavy.todos.some((t) => t.ref === r)).length;
    const ofLight = started.filter((r) => light.todos.some((t) => t.ref === r)).length;
    expect(started).toHaveLength(4);
    expect([ofHeavy, ofLight]).toEqual([3, 1]);
  });

  it("gives a weight of 0 only spare room", async () => {
    await setLocalCeiling(2);
    const none = await clientWith("None", 2);
    const some = await clientWith("Some", 1);
    await setClientWeight(LOCAL_CELL_ID, none.client.id, 0);
    await queue([...none.todos.map((t) => t.id), ...some.todos.map((t) => t.id)]);
    const { w, started } = world();

    await sweep(w);
    // Some's one todo first, then the spare slot to None.
    expect(started).toEqual([some.todos[0].ref, none.todos[0].ref]);
  });

  it("refuses a weight outside 0–10 or for a client the cell doesn't serve", async () => {
    const { client } = await clientWith("Bounds", 0);
    await expect(setClientWeight(LOCAL_CELL_ID, client.id, 11)).rejects.toThrow();
    await expect(setClientWeight(LOCAL_CELL_ID, client.id, -1)).rejects.toThrow();
    await expect(setClientWeight(LOCAL_CELL_ID, "no-such-client", 1)).rejects.toThrow();
  });
});

/**
 * A Do woken only to answer another Do's questions (AFK-673): `routeToOrigin`
 * revived it on a todo long closed, it answered in seconds, and then sat idle
 * while the asker held it awake — taking a slot it was not using.
 */
describe("a Do only answering another's questions", () => {
  async function anOriginAnswering(productId: string, wokenByRoute: boolean) {
    const closed = await createTodo(productId, "filed the work, long done", BY_HUMAN);
    await setTodoState(BY_PLATFORM, closed.id, "closed");
    const row = await createSession("todo", closed.id, "Do", "do");
    return { id: row.id, status: "idle" as SessionStatus, wokenByRoute };
  }

  it("holds no slot, so the Ready todo starts beside it, and the pill agrees", async () => {
    await setLocalCeiling(1);
    const product = await createProduct(`Answering origin ${Math.random()}`);
    const todo = await createTodo(product.id, "ready", BY_HUMAN);
    await queue([todo.id]);
    const { w, live, started } = world();
    live.push(await anOriginAnswering(product.id, true));

    expect(await queueStatus(w)).toMatchObject({ live: 0, cells: [{ ceiling: 1, live: 0 }] });
    await sweep(w);
    expect(started).toEqual([todo.ref]);
    expect(await queueStatus(w)).toMatchObject({ live: 1 });
  });

  it("counts again once the user has spoken to it", async () => {
    await setLocalCeiling(1);
    const product = await createProduct(`Origin taken back ${Math.random()}`);
    const todo = await createTodo(product.id, "ready", BY_HUMAN);
    await queue([todo.id]);
    const { w, live, started } = world();
    live.push(await anOriginAnswering(product.id, false));

    await sweep(w);
    expect(started).toEqual([]);
    expect(await queueStatus(w)).toMatchObject({ live: 1, cells: [{ ceiling: 1, live: 1 }] });
  });
});

describe("a todo a session reopens (AFK-5676)", () => {
  it("comes back unstopped in its placed epic, and the sweep starts it at its turn with nobody pressing Start", async () => {
    const { members } = await epicOf(2);
    const [closed, other] = members;
    await queue([closed.id]);
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await setTodoState(BY_PLATFORM, other.id, "closed", "done");
    const { productTools } = await import("./harness-mcp");
    const tools = await productTools(closed.productId, "s-exploration");
    const reopen = tools.find((t) => t.name === "close_todo")!;
    await reopen.run({ todo_id: closed.ref, reopen: true } as never);
    expect((await getTodo(closed.id))!).toMatchObject({ state: "open", stoppedAt: null, onActivityAt: null });
    expect(await queued(closed.id)).toBe(true);

    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([closed.ref]);
    expect((await getTodo(closed.id))!.onActivityAt).not.toBeNull();
  });
});

describe("an epic readied from its pane", () => {
  /** What the pane's `Ready N +M` press writes: `readyPlan` over the open members, a mark at a time. */
  async function readyEpic(members: { id: string }[]) {
    const todos = await Promise.all(members.map(async (m) => (await getTodo(m.id))!));
    const readings = await todoPlacingFor(todos, new Set());
    const plan = epicReadyPlan(
      todos.map((todo) => ({
        todo,
        live: false,
        placing: readings[todo.ref] ?? NO_PLACING,
      })),
    );
    for (const step of plan.steps) {
      await queue([step.todo.id, ...await Promise.all(step.with.map(async (ref) => (await getTodo(ref))!.id))]);
    }
    return plan;
  }

  it("starts nothing on members nobody readied", async () => {
    await epicOf(2);
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
  });

  it("readies a need outside the epic with its members, and the sweep works it first", async () => {
    const { product, members } = await epicOf(2);
    const [first, second] = members;
    const outside = await createTodo(product.id, "outside", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, second.id, outside.id);
    await addTodoNeed(BY_PLATFORM, second.id, first.id);

    const plan = await readyEpic(members);
    // A step a member: the first places the epic's row, the second the need it brings.
    expect(plan.steps).toHaveLength(2);
    expect(refs(plan.extra)).toEqual([outside.ref]);
    expect(plan.blockedBy).toEqual([]);
    expect(await queued(outside.id)).toBe(true);

    const { w, started } = world();
    await sweep(w);
    expect(started.sort()).toEqual([first.ref, outside.ref].sort());
    expect((await queueStatus(w)).stalledOn).toEqual([]);

    await setTodoState(BY_PLATFORM, first.id, "closed", "done");
    await setTodoState(BY_PLATFORM, outside.id, "closed", "done");
    await sweep(w);
    expect(started).toContain(second.ref);
  });

  it("keeps the place of an epic whose open work all waits, shipped or not, and starts that work there once its need is placed (AFK-1316)", async () => {
    const { product, epic, members } = await epicOf(2);
    // Rows of their own: a need in upkeep would be pulled to the epic's turn (AFK-2245).
    const outside = await alone(product.id, "outside");
    const other = await alone(product.id, "other");
    // Placed before the need was added: the need is not placed after the fact.
    await queue([members[0].id, other.id]);
    await addTodoNeed(BY_PLATFORM, members[0].id, outside.id);
    await addTodoNeed(BY_PLATFORM, members[1].id, outside.id);
    const { w, started } = world();
    const row = async () => (await readOrders()).byProduct.get(product.id)!.rows.find((r) => r.epicId === epic.id)!;
    // Its open work all waits: it keeps its place.
    await setLocalCeiling(1);
    await sweep(w);
    expect((await row()).state).toBe("placed");
    expect((await queueStatus(w)).stalledOn).toEqual([outside.ref]);
    expect(started).toEqual([other.ref]);

    // One member shipped, and only waiting work left: still placed, not delivered.
    await setTodoState(BY_PLATFORM, other.id, "closed", "done");
    const shipped = await createTodo(product.id, "shipped", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, shipped.id, epic.id);
    await setTodoState(BY_PLATFORM, shipped.id, "closed", "done");
    await sweep(w);
    expect(await row()).toMatchObject({ state: "placed", place: 1, onlyWaiting: true });

    await queue([outside.id]);
    await setLocalCeiling(4);
    await sweep(w);
    expect(started).toContain(outside.ref);
    expect(await row()).toMatchObject({ state: "placed", place: 1 });
  });

  it("leaves an iced member out of the press, and lists an iced need as one the press leaves as it is", async () => {
    const { members } = await epicOf(3);
    const [iced, blocked, plain] = members;
    await setTodoIced(BY_PLATFORM, iced.id, true);
    const skipIced = await readyEpic([plain, iced]);
    expect(refs(skipIced.steps.map((s) => s.todo))).toEqual([plain.ref]);

    // The first press placed the whole epic's row: take it out again.
    await clearOrders();
    await addTodoNeed(BY_PLATFORM, blocked.id, iced.id);
    const withNeed = await readyEpic([blocked]);
    expect(refs(withNeed.blockedBy)).toEqual([iced.ref]);
  });

  it("skips a Ready member someone is already chatting on", async () => {
    const { members } = await epicOf(1);
    const { w, started, hand } = world();
    await hand(members[0].id, "chat");
    await queue([members[0].id]);
    await sweep(w);
    expect(started).toEqual([]);
  });
});

describe("the Ready queue", () => {
  async function listOf(n: number) {
    const product = await createProduct(`Ready ${Math.random()}`);
    const filed: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < n; i++) filed.push(await createTodo(product.id, `r${i + 1}`, BY_HUMAN));
    return filed;
  }

  it("starts Ready todos oldest filed first up to the cap, and starting consumes the mark", async () => {
    const [a, b, c, unmarked] = await listOf(4);
    // Each mark joins the back of the queue (AFK-616), so this is the order.
    await queue([a.id, b.id, c.id]);
    const { w, started } = world();
    await setLocalCeiling(2);

    await sweep(w);
    expect(started).toEqual([a.ref, b.ref]);
    expect((await getTodo(a.id))!.onActivityAt).not.toBeNull();
    expect(await queued(c.id)).toBe(true);
    expect(await queueStatus(w)).toEqual({
      cells: [expect.objectContaining({ id: LOCAL_CELL_ID, ceiling: 2, live: 2 })],
      live: 2,
      queued: 1,
      stalledOn: [],
      heldForAccount: [],
      heldForAccountProducts: [],
      // Full with work queued is the sweep doing what it was told (AFK-1274).
      held: [],
      // The same, by product (AFK-979): what Overview counts at a scope.
      products: [
        expect.objectContaining({
          productId: a.productId,
          queued: 1,
          stalled: 0,
          live: 2,
          next: { ref: c.ref, at: 0 },
          accountAtLimit: false,
          overCeiling: false,
        }),
      ],
    });
    expect(started).not.toContain(unmarked.ref);
  });

  it("holds a Ready todo behind its need, and starts it once the need is done", async () => {
    const [need, todo] = await listOf(2);
    await addTodoNeed(BY_PLATFORM, todo.id, need.id);
    await queue([todo.id, need.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([need.ref]);
    // The need is on Activity with a live Do: it will finish by itself.
    expect((await queueStatus(w)).stalledOn).toEqual([]);

    await setTodoState(BY_PLATFORM, need.id, "closed", "done");
    await sweep(w);
    expect(started).toEqual([need.ref, todo.ref]);
  });

  it("reads a stall on a parked, iced or unready need, and names each blocker once", async () => {
    const [parked, iced, unready, x, y] = await listOf(5);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    for (const t of [x, y]) {
      await addTodoNeed(BY_PLATFORM, t.id, parked.id);
      await addTodoNeed(BY_PLATFORM, t.id, unready.id);
    }
    await addTodoNeed(BY_PLATFORM, y.id, iced.id);
    await queue([x.id, y.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    expect(await queueStatus(w)).toMatchObject({
      queued: 2,
      stalledOn: [parked.ref, iced.ref, unready.ref],
    });
  });

});

/*
 * AFK-342's spend ceiling, in `spend_ceilings` since AFK-1139: a reading the
 * sweep keeps fresh itself (rolling seven days off the ledger), and the only
 * thing besides an account's own stop that refuses a product new work.
 */
describe("the spend ceiling (AFK-342)", () => {
  it("refreshes the reading from the ledger and blocks once it crosses the cap", async () => {
    const product = await createProduct(`Ceiling ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    await setSpendCeiling(product.id, 50);
    await recordSpend({
      source: "eval",
      productId: product.id,
      costUsd: 75,
      label: "eval",
    });
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    expect((await spendCeilingFor(product.id))?.readingUsd).toBe(75);
  });

  it("starts it once the cap is raised past the reading", async () => {
    const product = await createProduct(`Ceiling ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    await setSpendCeiling(product.id, 50);
    await recordSpend({ source: "eval", productId: product.id, costUsd: 75, label: "eval" });
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);

    await setSpendCeiling(product.id, 100);
    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });

  it("credits a firing only to the ceiling that actually blocked a candidate, and only once per tick", async () => {
    const product = await createProduct(`Ceiling ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    await setSpendCeiling(product.id, 50);
    await recordSpend({ source: "eval", productId: product.id, costUsd: 75, label: "eval" });
    // At its cap, but no queued todo on this product to refuse — no firing.
    const idle = await createProduct(`Ceiling idle ${Math.random()}`);
    await setSpendCeiling(idle.id, 10);
    await recordSpend({ source: "eval", productId: idle.id, costUsd: 20, label: "eval" });
    const { w } = world();

    await sweep(w);
    expect((await spendCeilingFor(product.id))?.firedCount).toBe(1);
    expect((await spendCeilingFor(idle.id))?.firedCount).toBe(0);
    expect(await queued(todo.id)).toBe(true);

    await sweep(w);
    expect((await spendCeilingFor(product.id))?.firedCount).toBe(2);
  });

  it("stays out of the way of a product with no ceiling set", async () => {
    const product = await createProduct(`Ceiling ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });
});

/*
 * The account's own subscription window, "the platform's and no role's" —
 * unlike a product's ceiling this is not a `spend_ceilings` row, so it is read
 * straight off `limit_readings` and stops every product at once.
 */
describe("the global spend stop (AFK-342)", () => {
  it("starts nothing anywhere once the seven-day window is at 100%, and counts each tick it holds", async () => {
    const product = await createProduct(`Global ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    const before = await globalStopFiredCount();
    await recordLimitReading({
      accountId: "default",
      window: "seven_day",
      resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      utilization: 1,
    });
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    expect(await queued(todo.id)).toBe(true);
    expect(await globalStopFiredCount()).toBe(before + 1);
  });

  it("leaves the sweep alone under 100%", async () => {
    const product = await createProduct(`Global ${Math.random()}`);
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    await recordLimitReading({
      accountId: "default",
      window: "seven_day",
      resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      utilization: 0.42,
    });
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });
});

/*
 * Per account (AFK-429): an account at its limit holds its own clients' work
 * and nobody else's.
 */
describe("the meter guard (AFK-1946)", () => {
  // A week that resets in three days is four sevenths through: an even week reads 57%.
  const inThreeDays = () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

  async function guarded(utilization: number) {
    const n = Math.random();
    const client = await createClient(`Guarded ${n}`);
    const account = await createAccount(`Guarded ${n}`, `/tokens/guarded-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Guarded ${n}`, { clientId: client.id });
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization });
    // The default account is behind its week, whatever earlier tests left.
    await recordLimitReading({ accountId: "default", window: "seven_day", resetsAt: inThreeDays(), utilization: 0.1 });
    return { client, account, product };
  }

  it("holds a client's new starts while its subscription is more than 10 points ahead of its week, and revives its rests", async () => {
    const { client, product } = await guarded(0.8);
    const fresh = await createTodo(product.id, "new", BY_HUMAN);
    const resting = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const free = await createTodo((await createProduct(`Unguarded ${Math.random()}`)).id, "free", BY_HUMAN);
    await queue([fresh.id, free.id]);
    const { w, started, revived } = world();

    await sweep(w);
    expect(started).toEqual([free.ref]);
    expect(revived).toEqual([resting.ref]);
    const line = `${client.name}'s subscription is 23 points ahead of its week; new starts wait`;
    const status = await queueStatus(w);
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ meterHold: line });
    expect(status.held).toContainEqual(expect.objectContaining({ kind: "meter", client: client.name, ahead: 23, accounts: 1, refs: [fresh.ref] }));
    await clearOrders();
  });

  /*
   * The room rule (AFK-8265): with readings reaching back past the hour,
   * new starts wait only where the room won't last at the last 3 hours'
   * rate until the next subscription is back, here its own week's reset.
   */
  async function risen(from: number, to: number) {
    const g = await guarded(to);
    const resetsAt = inThreeDays();
    await recordLimitReading({ accountId: g.account.id, window: "seven_day", resetsAt, utilization: from, at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString() });
    await recordLimitReading({ accountId: g.account.id, window: "seven_day", resetsAt, utilization: to });
    return g;
  }

  it("lets a client's new starts through where its room lasts until its week resets, though it runs ahead of its week (AFK-8265)", async () => {
    // 69% since four hours ago, 12 points ahead: the old rule held it, but nothing rises, so the point past the reserve and the tail lasts.
    const { product } = await risen(0.69, 0.69);
    const fresh = await createTodo(product.id, "new", BY_HUMAN);
    await queue([fresh.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([fresh.ref]);
    await clearOrders();
  });

  it("holds where the room won't last at the last 3 hours' rate, in the room's words (AFK-8265)", async () => {
    // From 50% to 80% over the window: 10 points an hour, and 20 points of room with three days to the reset.
    const { client, account, product } = await risen(0.5, 0.8);
    const fresh = await createTodo(product.id, "new", BY_HUMAN);
    await queue([fresh.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    const line = `${client.name}'s subscription would run low at the last 3 hours' rate before ${account.name}'s week resets; new starts wait`;
    const status = await queueStatus(w);
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ meterHold: line });
    expect(status.held).toContainEqual(expect.objectContaining({ kind: "meter", client: client.name, ahead: expect.any(Number), room: true, accounts: 1, refs: [fresh.ref] }));
    await clearOrders();
  });

  it("never holds an incident, and lets go once the week is within 10 points", async () => {
    const { account, product } = await guarded(0.8);
    const fire = await createTodo(product.id, "fire", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, fire.id, "the line is down");
    await queue([fire.id]);
    const first = world();
    await sweep(first.w);
    expect(first.started).toEqual([fire.ref]);

    const next = await createTodo(product.id, "next", BY_HUMAN);
    await queue([next.id]);
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization: 0.66 });
    const later = world();
    await sweep(later.w);
    expect(later.started).toEqual([next.ref]);
    await clearOrders();
  });
  /*
   * Tier-1 upkeep starts past the guard as an incident does (AFK-3084), one
   * of each client's at a time, a resting one included; every other hold
   * still holds it.
   */
  const scored = (productId: string, todos: { id: string }[], tier: number) =>
    recordUpkeepScores(productId, null, todos.map((t) => ({ todoId: t.id, tier, likelihood: "certain" as const, belowFloorSince: null })));

  it("starts a tier-1 upkeep todo past it and holds a tier-3 one, saying what started anyway (AFK-3084)", async () => {
    const { client, product } = await guarded(0.8);
    const minor = await createTodo(product.id, "a defect", BY_HUMAN);
    const stopper = await createTodo(product.id, "the line stops", BY_HUMAN);
    await scored(product.id, [minor], 3);
    await scored(product.id, [stopper], 1);
    await queue([stopper.id, minor.id]);
    const { w, started } = world();

    // Before any sweep nothing started: the flag holds the tier-3 one and names nothing as started.
    const before = await queueStatus(w);
    const flag = before.held.find((f) => f.kind === "meter");
    expect(flag).toMatchObject({ refs: [minor.ref] });
    expect(flag).not.toHaveProperty("started");
    expect(before.products.find((p) => p.productId === product.id)?.meterStarted).toBeUndefined();

    await sweep(w);
    expect(started).toEqual([stopper.ref]);
    const line = `${client.name}'s subscription is 23 points ahead of its week; new starts wait`;
    const status = await queueStatus(w);
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ meterHold: line, meterStarted: { line, refs: [stopper.ref] } });
    expect(status.held).toContainEqual(expect.objectContaining({ kind: "meter", refs: [minor.ref], started: [stopper.ref] }));
    await clearOrders();
  });

  it("lets one tier-1 todo of a client past at a time, counting a resting one (AFK-3084)", async () => {
    const { client, product } = await guarded(0.8);
    const other = await createProduct(`Guarded sibling ${Math.random()}`, { clientId: client.id });
    const [a, b] = [await createTodo(product.id, "first", BY_HUMAN), await createTodo(other.id, "second", BY_HUMAN)];
    await scored(product.id, [a], 1);
    await scored(other.id, [b], 1);
    await queue([a.id, b.id]);
    const one = world();
    await sweep(one.w);
    expect(one.started).toEqual([a.ref]);
    await clearOrders();

    // A rest revives without meeting the guard, so it holds the client's next tier-1 start.
    const { product: rested } = await guarded(0.8);
    const resting = await createTodo(rested.id, "resting", BY_HUMAN);
    const next = await createTodo(rested.id, "next", BY_HUMAN);
    await scored(rested.id, [resting, next], 1);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), why: "a soak", for: "proving" });
    await queue([next.id]);
    const two = world();
    await sweep(two.w);
    expect(two.started).toEqual([]);
    await clearOrders();
  });

  it("still holds a tier-1 todo on an account out of usage (AFK-3084)", async () => {
    const { account, product } = await guarded(0.8);
    const stopper = await createTodo(product.id, "the line stops", BY_HUMAN);
    await scored(product.id, [stopper], 1);
    await queue([stopper.id]);
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization: 1 });
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    await clearOrders();
  });
});

describe("the global spend stop, per account", () => {
  const inThreeDays = () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

  async function onItsOwnAccount() {
    const n = Math.random();
    const client = await createClient(`Stopped ${n}`);
    const account = await createAccount(`Stopped ${n}`, `/tokens/stopped-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Stopped ${n}`, { clientId: client.id });
    return { account, product };
  }

  it("holds the capped account's clients and starts everyone else's", async () => {
    const { account, product } = await onItsOwnAccount();
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization: 1 });
    // The default account is under its limit, whatever earlier tests left.
    await recordLimitReading({ accountId: "default", window: "seven_day", resetsAt: inThreeDays(), utilization: 0.1 });
    const held = await createTodo(product.id, "held", BY_HUMAN);
    const free = await createTodo((await createProduct(`Free ${Math.random()}`)).id, "free", BY_HUMAN);
    await queue([held.id, free.id]);
    const before = await globalStopFiredCount();
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([free.ref]);
    expect(await queued(held.id)).toBe(true);
    expect(await globalStopFiredCount()).toBe(before + 1);
    await clearOrders();
  });

  it("lets the account go once a limits reset brings its week back under 100% (AFK-852)", async () => {
    const { account, product } = await onItsOwnAccount();
    const resetsAt = inThreeDays();
    const minute = 60 * 1000;
    for (const [i, utilization] of [0.1, 0.97, 1, 0, 0.05].entries()) {
      const at = new Date(Date.now() - (5 - i) * minute).toISOString();
      await recordLimitReading({ accountId: account.id, at, window: "seven_day", resetsAt, utilization });
    }
    const todo = await createTodo(product.id, "after the reset", BY_HUMAN);
    await queue([todo.id]);
    const { w, started } = world();

    await sweep(w);
    expect(started).toContain(todo.ref);
    await clearOrders();
  });

  it("counts no firing on a tick where the capped account had nothing waiting", async () => {
    const { account } = await onItsOwnAccount();
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: inThreeDays(), utilization: 1 });
    const before = await globalStopFiredCount();
    const { w } = world();

    await sweep(w);
    expect(await globalStopFiredCount()).toBe(before);
  });
});

/*
 * AFK-840: a paid account has no window. It holds its clients' work once a
 * daily, weekly or monthly budget is spent, until that period resets, or
 * once its provider refused on money, until a Check or a good turn clears
 * it. Clients on other accounts carry on, as with a full window.
 */
describe("a paid account's budgets", () => {
  async function onAPaidAccount() {
    const n = Math.random();
    const client = await createClient(`Northwind ${n}`);
    const account = await createAccount(`Northwind API ${n}`, `/tokens/paid-${n}.json`, { provider: "anthropic" });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`northwind-shop ${n}`, { clientId: client.id });
    await recordSpend({ source: "eval", costUsd: 12.5, productId: product.id, accountId: account.id });
    return { account, product };
  }

  it("holds a client whose daily budget is below today's spend, says why and when it lifts, and lets a raise release it", async () => {
    const { account, product } = await onAPaidAccount();
    await setAccountBudgets(account.id, { daily: 10, weekly: null, monthly: 500 });
    const held = await createTodo(product.id, "held", BY_HUMAN);
    const free = await createTodo((await createProduct(`Free ${Math.random()}`)).id, "free", BY_HUMAN);
    await queue([held.id, free.id]);
    const before = await globalStopFiredCount();
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([free.ref]);
    expect(await globalStopFiredCount()).toBe(before + 1);
    const line = `${account.name}'s daily budget is spent · resets at 00:00`;
    const queued = (await queueStatus(w)).products.find((p) => p.productId === product.id)!;
    expect(queued).toMatchObject({ accountAtLimit: true, accountStop: line });
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toBe(line);

    await setAccountBudgets(account.id, { daily: 20, weekly: null, monthly: 500 });
    await sweep(w);
    expect(started).toEqual([free.ref, held.ref]);
  });

  it("starts as before with no budget set, and holds at any period's budget", async () => {
    const { account, product } = await onAPaidAccount();
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    await setAccountBudgets(account.id, { daily: null, weekly: null, monthly: 12 });
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toMatch(
      new RegExp(`^${account.name.replace(/[.]/g, "\\.")}'s monthly budget is spent · resets \\d{1,2} \\w{3}$`),
    );
    await setAccountBudgets(account.id, { daily: null, weekly: null, monthly: null });
    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });

  it("holds while its provider's stop stands, and releases when it's cleared", async () => {
    const { account, product } = await onAPaidAccount();
    await markProviderStop(account.id, "Credit balance is too low.");
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toBe(
      `${account.name}'s provider stopped it: Credit balance is too low.`,
    );
    await clearProviderStop(account.id);
    await sweep(w);
    expect(started).toEqual([todo.ref]);
  });
});

/*
 * AFK-1983: an account whose own credential can't be read, or was refused,
 * fails every start on it. Stamped, it holds its clients' work in place, so
 * one fault costs one failed start rather than one per todo, and it lifts
 * by itself once the credential reads again or a Check signs in.
 */
describe("an account whose credential holds its work", () => {
  async function onAnAccount() {
    const n = Math.random();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cred-"));
    const tokenPath = path.join(dir, "token");
    const client = await createClient(`Keyless ${n}`);
    const account = await createAccount(`Keyless ${n}`, tokenPath);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Keyless ${n}`, { clientId: client.id });
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    return { account, product, todo, tokenPath };
  }

  it("holds an account stamped unreadable, says why, and lifts once its credential reads", async () => {
    const { account, product, todo, tokenPath } = await onAnAccount();
    await markCredentialUnreadable(account.id, `${account.name}'s Claude token could not be read from ${tokenPath} (ENOENT).`);
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    const line = `${account.name}'s Claude token can't be read · paste one in Settings`;
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toBe(line);
    expect((await queueStatus(w)).held).toContainEqual({ kind: "account", account: account.name, stop: line, resetsAt: null, refs: [todo.ref] });
    expect((await getAccount(account.id))!.credentialUnreadable).not.toBeNull();

    // Restored without anyone saving it in Settings: the next tick reads it.
    writeFileSync(tokenPath, "sk-ant-oat01-test\n");
    await sweep(w);
    expect((await getAccount(account.id))!.credentialUnreadable).toBeNull();
    expect(started).toEqual([todo.ref]);
  });

  it("reads an account's credential before starting work on it, and holds one it can't read with no start at all", async () => {
    const { account, product, todo, tokenPath } = await onAnAccount();
    const other = await createTodo((await createProduct(`Other ${Math.random()}`)).id, "other", BY_HUMAN);
    await queue([other.id]);
    const { w, started } = world();
    // Read only this test's account: the default's token is the host's own
    // file, which the lander's container doesn't have (AFK-1983's landing).
    w.credentialFault = (a) => (a.id === account.id ? credentialFault(a) : null);
    await sweep(w);
    // Nothing spawned on the account with no token file; the default's work still starts.
    expect(started).toEqual([other.ref]);
    expect((await getTodo(todo.id))!.startFailures).toBe(0);
    expect((await getAccount(account.id))!.credentialUnreadable).toEqual({ at: expect.any(String), why: expect.stringMatching(/could not be read .*ENOENT/) });
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toBe(`${account.name}'s Claude token can't be read · paste one in Settings`);

    writeFileSync(tokenPath, "sk-ant-oat01-test\n");
    await sweep(w);
    expect(started).toEqual([other.ref, todo.ref]);
  });

  it("holds an account its provider refused, and Checks it on a backoff until one signs in", async () => {
    const { account, product, todo, tokenPath } = await onAnAccount();
    writeFileSync(tokenPath, "sk-ant-oat01-test\n");
    await markTokenRefused(account.id);
    resetCredentialRechecksForTests();
    const checked: number[] = [];
    let signsIn = false;
    const { w, started } = world();
    w.checkCredential = async (a) => {
      if (a.id === account.id) checked.push(checked.length);
      return { signedIn: a.id === account.id && signsIn };
    };
    const tick = async (at: number) => {
      // The recheck's Checks run behind the tick; this one answers at once.
      await sweep(w, at);
      await new Promise((r) => setTimeout(r, 20));
    };
    const t0 = Date.now();
    await tick(t0);
    expect(started).toEqual([]);
    expect(await queuedReasonFor({ productId: product.id, owner: null }, w)).toBe(
      `Claude refused ${account.name}'s token · paste a fresh one in Settings`,
    );
    expect(checked).toHaveLength(1);

    // Within the first backoff nothing is Checked again.
    await tick(t0 + 5 * 60_000);
    expect(checked).toHaveLength(1);

    signsIn = true;
    await tick(t0 + REFUSED_CHECK_BASE_MS + 60_000);
    expect(checked).toHaveLength(2);
    expect((await getAccount(account.id))!.tokenRefusedAt).toBeNull();
    await tick(t0 + REFUSED_CHECK_BASE_MS + 120_000);
    expect(started).toEqual([todo.ref]);
  });

  it("backs a refused account's Checks off from 15 minutes to an hour", () => {
    expect([1, 2, 3, 4, 9].map(refusedCheckBackoffMs)).toEqual([15, 30, 60, 60, 60].map((m) => m * 60_000));
  });
});

/*
 * AFK-1053: a subscription serves only its holder. Work its account won't
 * serve is skipped in place, its mark and its rest kept, and named on the
 * queue; it starts once the hold lifts.
 */
describe("work waiting for an account its owner may use", () => {
  it("skips held work in place, keeps its mark and its due rest, and starts it once the hold lifts", async () => {
    const product = await createProduct(`Held ${Math.random()}`);
    const held = await createTodo(product.id, "held", BY_HUMAN);
    const free = await createTodo(product.id, "free", BY_HUMAN);
    const resting = await createTodo(product.id, "resting", BY_HUMAN);
    await queue([held.id, free.id]);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: new Date(Date.now() - 1000).toISOString(), why: "waiting", for: "blocked" });
    const holding = new Set([held.id, resting.id]);
    const { w, started, revived } = world();
    w.accountHold = async (t) => (holding.has(t.id) ? "needs an account its owner may use" : null);

    await sweep(w);
    expect(started).toEqual([free.ref]);
    expect(revived).toEqual([]);
    expect(await queued(held.id)).toBe(true);
    expect((await getTodo(resting.id))!.restWhy).toBe("waiting");
    const status = await queueStatus(w);
    expect(new Set(status.heldForAccount)).toEqual(new Set([held.ref, resting.ref]));
    // Each ref's product beside it, in the same order (AFK-4045).
    expect(status.heldForAccountProducts).toEqual(status.heldForAccount.map(() => product.id));
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ accountHeld: 2, next: null });

    holding.clear();
    await sweep(w);
    expect(started).toEqual([free.ref, held.ref]);
    expect(revived).toEqual([resting.ref]);
  });
});

describe("an incident (AFK-1181)", () => {
  async function listOf(n: number) {
    const product = await createProduct(`Incident ${Math.random()}`);
    const filed: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < n; i++) filed.push(await createTodo(product.id, `i${i + 1}`, BY_HUMAN));
    return filed;
  }

  it("starts ahead of every Ready todo without the mark, oldest incident first, and keeps its line", async () => {
    const [a, b, c, d] = await listOf(4);
    await queue([a.id, b.id]);
    await setTodoIncident(BY_PLATFORM, d.id, "prd returns 502 since the 14:10 deploy");
    // A millisecond apart at least, so the marks' order is the one written.
    await new Promise((r) => setTimeout(r, 5));
    await setTodoIncident(BY_PLATFORM, c.id, "the line starts nothing");
    const { w, started } = world();
    await setLocalCeiling(2);

    await sweep(w);
    expect(started).toEqual([d.ref, c.ref]);
    expect((await getTodo(d.id))!).toMatchObject({ incident: "prd returns 502 since the 14:10 deploy" });
    expect(await queued(a.id)).toBe(true);
    // On Activity it is in hand: not counted as waiting, and never started twice.
    expect((await queueStatus(w)).queued).toBe(2);
    await setLocalCeiling(4);
    await sweep(w);
    expect(started).toEqual([d.ref, c.ref, a.ref, b.ref]);
  });

  it("is counted in the queue and named next ahead of a Ready todo, before anything starts", async () => {
    const [ready, incident] = await listOf(2);
    await queue([ready.id]);
    await setTodoIncident(BY_PLATFORM, incident.id, "broken");
    const { w } = world();
    await setLocalCeiling(0);

    const product = (await queueStatus(w)).products.find((p) => p.productId === ready.productId)!;
    expect(product).toMatchObject({ queued: 2, next: { ref: incident.ref } });
  });

  it("is held as any start is: the cap, its needs, ice and a day", async () => {
    const [need, held, iced, scheduled, free] = await listOf(5);
    await addTodoNeed(BY_PLATFORM, held.id, need.id);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await setTodoSurfacesOn(BY_PLATFORM, scheduled.id, "2999-01-01");
    for (const t of [held, iced, scheduled, free]) await setTodoIncident(BY_PLATFORM, t.id, "broken");
    const { w, started } = world();

    await setLocalCeiling(0);
    await sweep(w);
    expect(started).toEqual([]);

    await setLocalCeiling(4);
    await sweep(w);
    expect(started).toEqual([free.ref]);
  });

  it("starts unchecked where the readiness check would hold a Ready todo", async () => {
    const [ready, incident] = await listOf(2);
    await setProductRole(ready.productId, "product_manager", true);
    await setProductRole(ready.productId, "ops_manager", true);
    await queue([ready.id]);
    await setTodoIncident(BY_PLATFORM, incident.id, "stg is down");
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([incident.ref]);
  });

  it("is taken off by a Stop or a reopen, which hand it to a person; a close keeps it as the record", async () => {
    const [stopped, closed] = await listOf(2);
    await setTodoIncident(BY_PLATFORM, stopped.id, "broken");
    await setTodoOnActivity(BY_PLATFORM, stopped.id, true);
    await setTodoOnActivity(BY_PLATFORM, stopped.id, false);
    expect((await getTodo(stopped.id))!).toMatchObject({ incident: null, incidentAt: null });

    await setTodoIncident(BY_PLATFORM, closed.id, "broken");
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    expect((await getTodo(closed.id))!.incident).toBe("broken");
    expect(await listIncidentTodos()).toEqual([]);
    await setTodoState(BY_PLATFORM, closed.id, "open");
    expect((await getTodo(closed.id))!).toMatchObject({ incident: null, incidentAt: null });
  });

  it("keeps when it was first marked through a rewording, and a blank line clears it", async () => {
    const [t] = await listOf(1);
    const first = (await setTodoIncident(BY_PLATFORM, t.id, "  broken  "))!;
    expect(first.incident).toBe("broken");
    expect(first.incidentAt).not.toBeNull();
    const reworded = (await setTodoIncident(BY_PLATFORM, t.id, "still broken"))!;
    expect(reworded).toMatchObject({ incident: "still broken", incidentAt: first.incidentAt });
    expect((await setTodoIncident(BY_PLATFORM, t.id, "   "))!).toMatchObject({ incident: null, incidentAt: null });
  });
});

/*
 * AFK-2910, ADR 0101. A placed row's todos start oldest filed first, and no
 * act brings one to the front: a todo filed later into the row starts after
 * its older siblings, and a surfaced or thawed one keeps its filing place.
 */
describe("a placed row's filing order", () => {
  async function runRow(prepare: (members: { id: string; ref: string }[]) => Promise<{ id: string; ref: string }[]>) {
    const product = await createProduct(`Filing ${Math.random()}`);
    const epic = await createEpic({ productId: product.id, title: "Run", label: "Run" });
    const members: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (const title of ["a", "b"]) members.push(await createTodo(product.id, title, BY_HUMAN));
    for (const t of members) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await queue([members[0].id]);
    const all = await prepare(members);
    for (const t of all) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    const { w, started, live, end } = world();
    await setLocalCeiling(1);
    for (let i = 0; i < all.length; i++) {
      await sweep(w);
      const ref = started[started.length - 1];
      const t = all.find((x) => x.ref === ref)!;
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await setTodoOnActivity(BY_PLATFORM, t.id, false);
      end(live[live.length - 1].id);
    }
    await setLocalCeiling(4);
    return started;
  }

  it("starts a todo filed later into a placed epic after its older siblings", async () => {
    let late = { id: "", ref: "" };
    const started = await runRow(async (members) => {
      late = await createTodo((await getTodo(members[0].id))!.productId, "a loose end", BY_HUMAN);
      return [...members, late];
    });
    expect(started[started.length - 1]).toBe(late.ref);
    expect(started).toHaveLength(3);
  });

  it("keeps a surfaced and a thawed todo in their filing place", async () => {
    let members: { id: string; ref: string }[] = [];
    const started = await runRow(async (m) => {
      const productId = (await getTodo(m[0].id))!.productId;
      const c = await createTodo(productId, "c", BY_HUMAN);
      await setTodoSurfacesOn(BY_PLATFORM, m[0].id, "2099-01-01");
      await setTodoIced(BY_PLATFORM, m[1].id, true);
      await setTodoSurfacesOn(BY_PLATFORM, m[0].id, null);
      await setTodoIced(BY_PLATFORM, m[1].id, false);
      members = [...m, c];
      return members;
    });
    expect(started).toEqual(members.map((t) => t.ref));
  });
});

describe("a person's stop (AFK-1184)", () => {
  it("holds a todo stopped by hand out of its placed row's order until a person starts it", async () => {
    const product = await createProduct(`Stop ${Math.random()}`);
    const epic = await createEpic({ productId: product.id, title: "Run", label: "Run" });
    const [a, b] = [await createTodo(product.id, "a", BY_HUMAN), await createTodo(product.id, "b", BY_HUMAN)];
    for (const t of [a, b]) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await queue([a.id]);
    const { w, started, live } = world();
    await setLocalCeiling(1);

    await sweep(w);
    expect(started).toEqual([a.ref]);
    // Stop on its Do's card: the Do ends, and the todo comes off Activity.
    live[0].status = "ended";
    await setTodoOnActivity(BY_PLATFORM, a.id, false);
    expect((await getTodo(a.id))!.stoppedAt).not.toBeNull();
    for (let i = 0; i < 3; i++) await sweep(w);
    // The row's other member starts; the stopped one never does.
    expect(started).toEqual([a.ref, b.ref]);
    expect(await queued(a.id)).toBe(false);

    // A person's Start lifts the hold.
    await setTodoOnActivity(BY_PLATFORM, a.id, true);
    expect((await getTodo(a.id))!.stoppedAt).toBeNull();
  });

  it("holds a reopened todo too, and a close clears the hold", async () => {
    const product = await createProduct(`Reopen ${Math.random()}`);
    const t = await createTodo(product.id, "t", BY_HUMAN);
    await queue([t.id]);
    await setTodoState(BY_PLATFORM, t.id, "closed", "done");
    await setTodoState(BY_PLATFORM, t.id, "open");
    expect((await getTodo(t.id))!.stoppedAt).not.toBeNull();
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    await setTodoState(BY_PLATFORM, t.id, "closed", "wont_do");
    expect((await getTodo(t.id))!.stoppedAt).toBeNull();
  });

  it("leaves ranked_at alone when a row is placed", async () => {
    const t = await createTodo((await createProduct(`Rank ${Math.random()}`)).id, "t", BY_HUMAN);
    const before = (await getTodo(t.id))!;
    await queue([t.id]);
    const after = (await getTodo(t.id))!;
    expect(after.rankedAt).toEqual(before.rankedAt);
  });
});

describe("a Do resting on the clock (AFK-407)", () => {
  const NOW = Date.parse("2026-09-24T11:00:00.000Z");
  /** A todo on Activity whose Do rested until `at`, with nothing live on it. */
  async function resting(at: string, title = "resting") {
    const product = await createProduct(`Rest ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at, why: "the 11:00 assembly", for: "proving" });
    return { product, todo };
  }

  it("revives a due rest, clears its pair, and leaves one not yet due alone", async () => {
    const { todo: due } = await resting("2026-09-24T10:59:00.000Z", "due");
    const { todo: later } = await resting("2026-09-24T11:30:00.000Z", "later");
    const { w, revived } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([due.ref]);
    expect(await getTodo(due.id)).toMatchObject({ restAt: null, restWhy: null });
    expect((await getTodo(later.id))!.restAt).toBe("2026-09-24T11:30:00.000Z");
  });

  it("takes headroom before Ready, longest-due first, and waits for it when there is none", async () => {
    await setLocalCeiling(2);
    const { todo: older } = await resting("2026-09-24T10:00:00.000Z", "older");
    const { todo: newer } = await resting("2026-09-24T10:30:00.000Z", "newer");
    const { todo: third } = await resting("2026-09-24T10:45:00.000Z", "third");
    const readyTodo = await createTodo((await createProduct(`Rest ready ${Math.random()}`)).id, "ready", BY_HUMAN);
    await queue([readyTodo.id]);
    const { w, revived, started, end, live } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([older.ref, newer.ref]);
    expect(started).toEqual([]);
    // The third waits, still resting, for a slot.
    expect((await getTodo(third.id))!.restAt).not.toBeNull();

    end(live[0].id);
    await sweep(w, NOW);
    expect(revived).toEqual([older.ref, newer.ref, third.ref]);
    expect(started).toEqual([]);
  });

  it("waits at a cap of 0, as Ready does, and the pill counts it", async () => {
    await setLocalCeiling(0);
    const { todo } = await resting("2026-09-24T10:59:00.000Z");
    const { w, revived } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect((await getTodo(todo.id))!.restAt).not.toBeNull();
    expect((await queueStatus(w, NOW)).queued).toBe(1);
  });

  it("does not revive a todo something is live on", async () => {
    const { todo } = await resting("2026-09-24T10:59:00.000Z");
    const { w, revived, hand } = world();
    await hand(todo.id);
    // `hand` re-marks it, which is a Start and clears the rest; put it back.
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-09-24T10:59:00.000Z", why: "still finishing", for: "blocked" });

    await sweep(w, NOW);
    expect(revived).toEqual([]);
  });

  it("demotes a revive that cannot happen to parked, with the reason", async () => {
    const { todo } = await resting("2026-09-24T10:59:00.000Z");
    const { w, revived, refuseRevive } = world();
    refuseRevive.set(todo.id, "no Do session to resume");

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect((await getTodo(todo.id))!.restAt).toBeNull();
    // `restAtLabel` reads the wall clock, not NOW, so the hour is only
    // printed while the real day is still 24 Sep; any label will do here.
    expect((await getTodo(todo.id))!.restWhy).toMatch(/^missed .+ · no Do session to resume$/);
    // Demoted once: the next tick has nothing due.
    refuseRevive.clear();
    await sweep(w, NOW);
    expect(revived).toEqual([]);
  });

  it("is cleared by a Start, a close and taking the card off", async () => {
    const { todo: a } = await resting("2026-09-24T12:00:00.000Z", "a");
    const { todo: b } = await resting("2026-09-24T12:00:00.000Z", "b");
    const { todo: c } = await resting("2026-09-24T12:00:00.000Z", "c");
    await setTodoOnActivity(BY_PLATFORM, a.id, true);
    await setTodoState(BY_PLATFORM, b.id, "closed", "done");
    await setTodoOnActivity(BY_PLATFORM, c.id, false);
    for (const t of [a, b, c]) expect(await getTodo(t.id)).toMatchObject({ restAt: null, restWhy: null });
  });
});

describe("a Do waiting on an event (AFK-472)", () => {
  const NOW = Date.parse("2026-09-24T11:00:00.000Z");
  async function waiting(title: string) {
    const product = await createProduct(`Wait ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    return { product, todo };
  }

  it("revives a Do waiting on a todo once that todo closes, whatever its outcome", async () => {
    const { todo, product } = await waiting("waits");
    const other = await createTodo(product.id, "the thing", BY_HUMAN);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "todo", todoId: other.id, ref: other.ref }, why: "its deploy" });
    const { w, revived } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    await setTodoState(BY_PLATFORM, other.id, "closed", "wont_do");
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, restWhy: null });
  });

  it("revives a tier wait only once the park sweep has stamped it met", async () => {
    const { todo } = await waiting("tier");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url: "https://stg.example/health", commit: "abc1234" }, why: "stg" });
    const { w, revived } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    await markWaitMet(todo.id);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
  });

  // AFK-4483: a Do a server adopted never ended on its wait, and hears it only from here.
  it("tells a met wait to the Do idle on it, and nothing to one whose wait is unmet or that is still in its turn", async () => {
    const met = (await waiting("live met")).todo;
    const unmet = (await waiting("live unmet")).todo;
    const running = (await waiting("live running")).todo;
    const { w, hand } = world();
    await hand(met.id, "do", "idle");
    await hand(unmet.id, "do", "idle");
    // Still in the turn that parked it, which ends it.
    await hand(running.id, "do", "running");
    for (const t of [met, unmet, running]) await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "health", url: "https://stg.example/health", commit: "abc1234" }, why: "stg" });
    await markWaitMet(met.id);
    await markWaitMet(running.id);
    const told: string[] = [];
    w.reviveRest = async (id) => {
      told.push(id);
      return null;
    };

    await sweep(w, NOW);
    expect(told).toEqual([met.id]);
  });

  it("never revives a session wait by itself — a message does that", async () => {
    const { todo } = await waiting("word");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    const { w, revived } = world();
    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "session", name: "x/role/X-1" });
  });

  it("names the event on a revive that cannot happen", async () => {
    const { todo, product } = await waiting("missed");
    const other = await createTodo(product.id, "the thing", BY_HUMAN);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "todo", todoId: other.id, ref: other.ref }, why: "its deploy" });
    await setTodoState(BY_PLATFORM, other.id, "closed");
    const { w, refuseRevive } = world();
    refuseRevive.set(todo.id, "no Do session to resume");

    await sweep(w, NOW);
    expect(await getTodo(todo.id)).toMatchObject({
      waitOn: null,
      restWhy: `missed ${other.ref} closing · no Do session to resume`,
    });
  });

  it("is replaced by a clock rest, and cleared by a Start, a close and taking the card off", async () => {
    const { todo: a } = await waiting("a");
    const { todo: b } = await waiting("b");
    const { todo: c } = await waiting("c");
    for (const t of [a, b, c]) {
      await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "session", name: "x/role/X-1" }, why: "word" });
    }
    await setTodoRest(BY_PLATFORM, a.id, { at: "2026-09-24T12:00:00.000Z", why: "noon", for: "blocked" });
    expect(await getTodo(a.id)).toMatchObject({ waitOn: null, restAt: "2026-09-24T12:00:00.000Z" });
    await setTodoOnActivity(BY_PLATFORM, a.id, true);
    await setTodoState(BY_PLATFORM, b.id, "closed", "done");
    await setTodoOnActivity(BY_PLATFORM, c.id, false);
    for (const t of [a, b, c]) expect(await getTodo(t.id)).toMatchObject({ waitOn: null, restWhy: null, restAt: null });
  });
});

describe("answers owed to a parked Do (AFK-589)", () => {
  const NOW = Date.parse("2026-10-08T09:00:00.000Z");
  /** A todo on Activity whose Do parked on its origin, the origin's answer not yet in. */
  async function parkedOnOrigin(title = "asked") {
    const product = await createProduct(`Owed ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "origin", sessionId: "origin-1", name: "AFK-571" }, why: "AFK-571's answer to: Scope" });
    return { product, todo };
  }

  it("never revives a Do parked on its origin until its answer is due", async () => {
    const { todo } = await parkedOnOrigin();
    const { w, revived } = world();
    await sweep(w, NOW);
    expect(revived).toEqual([]);
    await markAnswersDue(todo.id);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
  });

  it("is stamped due whatever the Do was waiting on, and on nothing at all", async () => {
    const product = await createProduct(`Owed ${Math.random()}`);
    const onNothing = await createTodo(product.id, "parked on nothing", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, onNothing.id, true);
    const onAClock = await createTodo(product.id, "resting till tomorrow", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, onAClock.id, true);
    await setTodoRest(BY_PLATFORM, onAClock.id, { at: "2026-10-09T09:00:00.000Z", why: "tomorrow", for: "blocked" });
    const { w, revived } = world();
    await sweep(w, NOW);
    expect(revived).toEqual([]);
    await markAnswersDue(onNothing.id);
    await markAnswersDue(onAClock.id);
    await sweep(w, NOW);
    expect(revived.sort()).toEqual([onNothing.ref, onAClock.ref].sort());
  });

  it("goes ahead of Ready, inside the global cap", async () => {
    await setLocalCeiling(1);
    const ready = await createTodo((await createProduct(`Owed ${Math.random()}`)).id, "new work", BY_HUMAN);
    await queue([ready.id]);
    const { todo } = await parkedOnOrigin();
    await markAnswersDue(todo.id);
    const { w, revived, started } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect(started).toEqual([]);
    // Full: a second answer due waits for a slot like anything else.
    const { todo: second } = await parkedOnOrigin("second");
    await markAnswersDue(second.id);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect((await getTodo(second.id))!.waitMetAt).not.toBeNull();
  });

  it("is held, not demoted, where its product's spend ceiling refuses new work", async () => {
    const { product, todo } = await parkedOnOrigin("owed");
    const plain = await createTodo(product.id, "a plain rest", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, plain.id, true);
    await setTodoRest(BY_PLATFORM, plain.id, { at: "2026-10-08T08:00:00.000Z", why: "the hour", for: "blocked" });
    await markAnswersDue(todo.id);
    await setSpendCeiling(product.id, 50);
    await recordSpend({ source: "eval", productId: product.id, costUsd: 75, label: "eval" });
    const { w, revived } = world();
    w.owesAnswers = async (id) => id === todo.id;

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: { kind: "origin" } });
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect((await getTodo(plain.id))!.restWhy).toMatch(/^missed .+ · the spend ceiling on its product refuses new work$/);

    await setSpendCeiling(product.id, 100);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
  });

  // AFK-8319: an open need written since its Start held the answers, while new Dos started.
  it("revives past an open need written since its Start, while saved peer words stay held", async () => {
    const { product, todo } = await parkedOnOrigin("answered");
    const need = await createTodo(product.id, "an ask it needs", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, todo.id, need.id);
    const told = await createTodo(product.id, "told by a peer", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, told.id, true);
    await addTodoNeed(BY_PLATFORM, told.id, need.id);
    const session = await createSession("todo", todo.id, "Do", "do");
    const q = await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Go on?", options: [{ label: "Yes" }, { label: "No" }] });
    // Stamped due as saved peer words stamp it, with no answer owed.
    await markAnswersDue(told.id);
    const { w, revived } = world();

    await sweep(w, NOW);
    expect(revived).toEqual([]);
    await answerDeferredQuestion(q.id, ["Yes"], null);
    await markAnswersDue(todo.id);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect((await getTodo(told.id))!.waitMetAt).not.toBeNull();
  });
});

/**
 * AFK-1649: a peer's message to a parked Do revived it at once, outside the
 * cell's ceiling. Now it is saved, the Do stamped due, and
 * this sweep's due-rest pass revives it like owed answers.
 */
describe("a peer's message to a parked Do (AFK-1649)", () => {
  const NOW = Date.parse("2026-10-20T14:29:00.000Z");
  /** A todo on Activity whose Do has parked with a resume handle, and its peer name. */
  async function aParkedDo(title = "parked") {
    const product = await createProduct(`Messaged ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/do/X-1384" }, why: "the hub release" });
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    return { product, todo, name: `${(await getProduct(product.id))!.slug}/do/${todo.ref}` };
  }

  it("in a full cell is stamped due and revives nothing, then goes ahead of a Ready todo once a slot frees", async () => {
    await setLocalCeiling(1);
    const ready = await createTodo((await createProduct(`Messaged ${Math.random()}`)).id, "new work", BY_HUMAN);
    const { w, revived, started, hand, end } = world();
    const holder = await hand((await createTodo((await createProduct(`Messaged ${Math.random()}`)).id, "holds the slot", BY_HUMAN)).id);
    const { todo, name } = await aParkedDo();

    expect(await peerMessages.deliverToParked("x/do/X-1384", name, "It's live.")).toBeTruthy();
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);
    await queue([ready.id]);
    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect(started).toEqual([]);

    end(holder);
    await sweep(w, NOW);
    expect(revived).toEqual([todo.ref]);
    expect(started).toEqual([]);
  });

  it("is held, not demoted, where its product's spend ceiling refuses new work", async () => {
    const { product, todo, name } = await aParkedDo();
    expect(await peerMessages.deliverToParked("x/do/X-1384", name, "It's live.")).toBeTruthy();
    await setSpendCeiling(product.id, 50);
    await recordSpend({ source: "eval", productId: product.id, costUsd: 75, label: "eval" });
    const { w, revived } = world();
    w.owesAnswers = async (id) => await owedAnswers.owesAnswers(id);
    await sweep(w, NOW);
    expect(revived).toEqual([]);
    expect((await getTodo(todo.id))!.restWhy).toBe("the hub release");
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
  });
});

/*
 * AFK-9801: the load line (AFK-549) is gone. The machine's five-minute
 * average, which `node:os` reads far past any line in this file, holds no
 * start and no revive, and a stored multiple from before is read by nothing.
 */
describe("the machine's load", () => {
  const NOW = Date.parse("2026-10-06T11:45:00.000Z");

  it("holds no start and no due rest, whatever the average or a stored multiple says", async () => {
    expect(loadavg()[1]).toBeGreaterThan(1_000 * cpus().length);
    await setSetting("do_load_multiple", "1");
    const product = await createProduct(`Load ${Math.random()}`);
    const todo = await createTodo(product.id, "ready", BY_HUMAN);
    await queue([todo.id]);
    const rested = await createTodo(product.id, "rested", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, rested.id, true);
    await setTodoRest(BY_PLATFORM, rested.id, { at: "2026-10-06T11:00:00.000Z", why: "the hour", for: "blocked" });
    const { w, started, revived } = world();

    await sweep(w, NOW);
    expect(started).toEqual([todo.ref]);
    expect(revived).toEqual([rested.ref]);
    const status = await queueStatus(w, NOW);
    expect(status).not.toHaveProperty("heldByLoad");
    expect(status).not.toHaveProperty("loadMultiple");
  });
});

describe("a start that failed before its process was up (AFK-548)", () => {
  it("holds a Ready todo back until its backoff has run, then starts it", async () => {
    const { w, started } = world();
    const product = await createProduct(`Backoff ${Math.random()}`);
    const todo = await createTodo(product.id, "came back to Ready", BY_HUMAN);
    await queue([todo.id]);
    await recordStartFailure(todo.id, "didn't start · no token");
    await recordStartFailure(todo.id, "didn't start · no token");
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);

    expect(await sweep(w, at + 60_000)).toEqual([]);
    // Two failures: two minutes.
    expect(await sweep(w, at + 120_001)).toEqual([todo.id]);
    expect(started).toEqual([todo.ref]);
  });

  it("words the next try in the board's zone, never the process's (AFK-8754)", async () => {
    const { w } = world();
    const product = await createProduct(`Backoff ${Math.random()}`);
    const was = process.env.TZ;
    process.env.TZ = "UTC";
    vi.stubEnv("AFK_TIME_ZONE", "Europe/London");
    try {
      // One failure at 23:29 UTC on 14 Jun 2027 is tried again at 23:30 UTC: 00:30 in London's summer.
      const failed = { id: "no-such-todo", productId: product.id, owner: null, startFailedAt: "2027-06-14T23:29:00.000Z", startFailedWhy: "didn't start · no token", startFailures: 1 };
      expect(await queuedReasons(w, Date.parse("2027-06-14T23:29:10.000Z"))(failed)).toBe("the last start didn't come up (no token), and it is tried again at 00:30");
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
      vi.unstubAllEnvs();
    }
  });

  it("holds a due rest back the same way, without demoting it", async () => {
    const { w, revived } = world();
    const product = await createProduct(`Backoff ${Math.random()}`);
    const todo = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-01-01T00:00:00.000Z", why: "the deploy", for: "blocked" });
    await recordStartFailure(todo.id, "didn't start · no token");
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);

    expect(await sweep(w, at + 30_000)).toEqual([]);
    expect(await getTodo(todo.id)).toMatchObject({ restWhy: "the deploy" });
    expect(await sweep(w, at + 60_001)).toEqual([todo.id]);
    expect(revived).toEqual([todo.ref]);
  });

  it("retries untold answers outside the cap, paced only by the backoff", async () => {
    const { w } = world();
    await setLocalCeiling(0);
    const product = await createProduct(`Backoff ${Math.random()}`);
    const todo = await createTodo(product.id, "owed answers", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await recordStartFailure(todo.id, "didn't start · no token");
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);
    const retried: string[] = [];
    w.startFailed = async () => [(await getTodo(todo.id))!];
    w.retryAnswers = async (id) => {
      retried.push(id);
      return true;
    };

    await sweep(w, at + 30_000);
    expect(retried).toEqual([]);
    await sweep(w, at + 60_001);
    expect(retried).toEqual([todo.id]);
  });
});

/**
 * A fresh Do on Activity whose start never came up (AFK-4262): a person's
 * Start, or a retry, that died before its first turn and left no resume
 * handle. The sweep starts it again on the backoff, ahead of new work.
 */
describe("a fresh start on Activity that never came up (AFK-4262)", () => {
  /** The world, with the sweep's real reads of failed starts and a scripted retry that comes up, or dies as the first did. */
  function retrying() {
    const scripted = world();
    const retried: string[] = [];
    const dies = { next: false };
    scripted.w.startFailed = async () => await listStartFailedTodos();
    scripted.w.freshStartNeverUp = async (todoId) => await sessionStarts.freshStartNeverUp(todoId);
    scripted.w.retryStart = async (todoId) => {
      const row = await createSession("todo", todoId, "Do", "do");
      retried.push((await getTodo(todoId))!.ref);
      if (dies.next) {
        // As `watchStart` settles a start that died before its first turn.
        await recordSessionStatus(row.id, "error");
        await recordStartFailure(todoId, "didn't start · its runner died");
        return;
      }
      scripted.live.push({ id: row.id, status: "running" });
    };
    return { ...scripted, retried, dies };
  }

  /** A person's Start whose Do died before it came up: on Activity, its row errored with no resume handle. */
  async function diedOnStart(title: string) {
    const product = await createProduct(`Retry ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await recordSessionStatus(row.id, "error");
    await recordStartFailure(todo.id, "didn't start · its runner died");
    return { product, todo, row, at: Date.parse((await getTodo(todo.id))!.startFailedAt!) };
  }

  it("starts it again once its backoff has run, ahead of a new Do that would take its room", async () => {
    await setLocalCeiling(1);
    const { w, started, retried } = retrying();
    const { todo, at } = await diedOnStart("died on Start");
    const other = await createTodo((await createProduct(`Waiting ${Math.random()}`)).id, "new work", BY_HUMAN);
    await queue([other.id]);

    expect(await sweep(w, at + 60_001)).toEqual([todo.id]);
    expect(retried).toEqual([todo.ref]);
    expect(started).toEqual([]);
    expect(await getTodo(todo.id)).toMatchObject({ onActivityAt: expect.any(String) });
  });

  it("backs a second failure off for two minutes, stays on Activity, and tries a third time after", async () => {
    const { w, retried, dies } = retrying();
    const { todo, at } = await diedOnStart("dies twice");
    dies.next = true;

    expect(await sweep(w, at + 30_000)).toEqual([]);
    await sweep(w, at + 60_001);
    expect(retried).toEqual([todo.ref]);
    const second = (await getTodo(todo.id))!;
    expect(second).toMatchObject({ startFailures: 2, onActivityAt: expect.any(String) });
    const at2 = Date.parse(second.startFailedAt!);

    dies.next = false;
    await sweep(w, at2 + 60_001);
    expect(retried).toEqual([todo.ref]);
    await sweep(w, at2 + 120_001);
    expect(retried).toEqual([todo.ref, todo.ref]);
  });

  // AFK-3841: a start the restart took is due on the first tick once adoption settles.
  it("starts a start lost to a restart again on the first tick after adoption settles, with no backoff", async () => {
    const { w, retried } = retrying();
    const product = await createProduct(`Lost ${Math.random()}`);
    const todo = await createTodo(product.id, "lost to a restart", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await recordSessionStatus(row.id, "error");
    await recordLostStarts([row.id]);
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);

    const settled = { now: false };
    w.adoptionSettled = () => settled.now;
    expect(await sweep(w, at)).toEqual([]);
    expect(retried).toEqual([]);
    settled.now = true;
    expect(await sweep(w, at)).toEqual([todo.id]);
    expect(retried).toEqual([todo.ref]);
  });

  /** A Do the restart took before its first turn, its todo carrying the lost-start line (AFK-3841). */
  async function lostToRestart(title: string) {
    const product = await createProduct(`Lost ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await recordSessionStatus(row.id, "error");
    await recordLostStarts([row.id]);
    return { todo: (await getTodo(todo.id))!, at: Date.parse((await getTodo(todo.id))!.startFailedAt!) };
  }

  // AFK-5468: on a hub a person's Start waits in afk's queue for room, so a
  // retry held outside it waited while later Starts went ahead.
  it("starts a lost start again past a full cell paused at todos, on the first tick after adoption settles, promising no room", async () => {
    const { w, retried, started } = retrying();
    const promised: string[] = [];
    w.roomForDo = async () => false;
    w.promiseRoom = async (todo) => void promised.push(todo.id);
    await pauseCell(LOCAL_CELL_ID, "todos", "Laurence", pauseActs([]).a);
    const { todo, at } = await lostToRestart("cut off by a leader roll");
    const other = await createTodo((await createProduct(`Waiting ${Math.random()}`)).id, "new work", BY_HUMAN);
    await queue([other.id]);

    const settled = { now: false };
    w.adoptionSettled = () => settled.now;
    expect(await sweep(w, at)).toEqual([]);
    settled.now = true;
    expect(await sweep(w, at)).toEqual([todo.id]);
    expect(retried).toEqual([todo.ref]);
    expect(promised).toEqual([]);
    // The pause still holds new work.
    expect(started).toEqual([]);
  });

  it("holds a retry for any other hold, which its card names in place of a due next try", async () => {
    const { w, retried } = retrying();
    w.roomForDo = async () => false;
    const { todo, at } = await lostToRestart("held by a pause");
    // A full cell alone holds nothing.
    expect(await retryHolds(w, at)(todo)).toBeNull();
    expect(cardNextTry(todo, true, at, null)).toBe("next try any moment");

    await pauseCell(LOCAL_CELL_ID, "turn", null, pauseActs([]).a);
    expect(await sweep(w, at)).toEqual([]);
    expect(retried).toEqual([]);
    const line = await retryHolds(w, at)(todo);
    expect(line).toBe(`${(await localCell())!.name} is paused`);
    expect(cardNextTry(todo, true, at, line)).toBe(`next try held: ${line}`);
    // Inside its backoff the card still names the time.
    await recordStartFailure(todo.id, "didn't start · no token");
    const failed = (await getTodo(todo.id))!;
    expect(cardNextTry(failed, true, Date.parse(failed.startFailedAt!), line)).toMatch(/^next try at /);
  });

  it("leaves one whose Do has a resume handle, was ended by a person, or was stopped", async () => {
    const { w, retried } = retrying();
    const handled = await diedOnStart("has a handle");
    await setSessionCliId(handled.row.id, "cli-1");
    const ended = await diedOnStart("ended by hand");
    await appendSessionEvent(ended.row.id, "session_ended", { by: "you" });
    const later = Math.max(handled.at, ended.at) + 60 * 60_000;

    await sweep(w, later);
    expect(retried).toEqual([]);
  });
});

describe("a Do no node of its cell can hold (AFK-2509)", () => {
  const LINE = "a do session needs 4608 MiB, more than a node of Fixture's cell's pool holds (4096 MiB)";
  /** A hub's world whose cell has room for nothing, and whose node can never hold this product's Do. */
  function hub(never: string) {
    const scripted = world();
    scripted.w.roomForDo = async () => false;
    scripted.w.neverHoldsDo = async (productId) => (productId === never ? LINE : null);
    return scripted;
  }

  it("fails a fresh start on the first tick with neverHeld's line, and holds the rest for room", async () => {
    const product = await createProduct(`Never ${Math.random()}`);
    const other = await createProduct(`Room ${Math.random()}`);
    const [todo, waiting] = [await createTodo(product.id, "too big", BY_HUMAN), await createTodo(other.id, "waits for room", BY_HUMAN)];
    await queue([todo.id]);
    await queue([waiting.id]);
    const { w, started } = hub(product.id);

    expect(await sweep(w)).toEqual([]);
    expect(started).toEqual([]);
    expect(await getTodo(todo.id)).toMatchObject({ startFailedWhy: `didn't start · ${LINE}`, startFailures: 1 });
    // One its cell only has no room for yet still waits, saying nothing.
    expect(await getTodo(waiting.id)).toMatchObject({ startFailedAt: null, startFailures: 0 });
    // And the failure is retried on the backoff, not every tick.
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);
    await sweep(w, at + 30_000);
    expect((await getTodo(todo.id))!.startFailures).toBe(1);
    await sweep(w, at + 60_001);
    expect((await getTodo(todo.id))!.startFailures).toBe(2);
  });

  it("demotes a due rest to parked on the first tick, with neverHeld's line as its missed line", async () => {
    const product = await createProduct(`Never ${Math.random()}`);
    const todo = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-01-01T00:00:00.000Z", why: "the deploy", for: "blocked" });
    const { w, revived } = hub(product.id);

    expect(await sweep(w)).toEqual([]);
    expect(revived).toEqual([]);
    const after = (await getTodo(todo.id))!;
    expect(after.restAt).toBeNull();
    expect(after.restWhy).toMatch(/^missed /);
    expect(after.restWhy!.endsWith(` · ${LINE}`)).toBe(true);
    expect(after.onActivityAt).not.toBeNull();
  });
});

describe("the backoff", () => {
  it("is a minute, doubling, to an hour", () => {
    expect([0, 1, 2, 3, 6, 7, 40].map(startBackoffMs)).toEqual([
      0, 60_000, 120_000, 240_000, 1_920_000, 3_600_000, 3_600_000,
    ]);
  });

  it("is forgotten when a human places the todo again", async () => {
    const product = await createProduct(`Backoff ${Math.random()}`);
    const todo = await createTodo(product.id, "placed by hand", BY_HUMAN);
    await recordStartFailure(todo.id, "didn't start · no token");
    await placeTodo(BY_PLATFORM, (await getTodo(todo.id))!);
    expect(await getTodo(todo.id)).toMatchObject({ startFailedAt: null, startFailedWhy: null, startFailures: 0 });
  });
});

/**
 * The first tick after a restart (AFK-705): the runners still working are
 * spared by the boot sweep and adopted at their first hello, and until then
 * the live list is short of their Dos — so the sweep starts and revives
 * nothing, under either cap, until they are adopted or their grace has run.
 */
describe("the first tick after a restart (AFK-705)", () => {
  const BOOT = Date.parse("2026-10-10T20:07:51.000Z");
  const GRACE = 30_000;

  /** A world booted with `n` spared runners holding Dos on `productId`, none adopted yet. */
  async function booted(n: number, productId: string) {
    const fx = world();
    const spared: { id: string; status: SessionStatus }[] = [];
    for (let i = 0; i < n; i++) {
      const todo = await createTodo(productId, `still working ${i}`, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      spared.push({ id: (await createSession("todo", todo.id, "Do", "do")).id, status: "running" });
    }
    spareForAdoption(spared.map((s) => s.id), BOOT);
    let now = BOOT;
    fx.w.adoptionSettled = () => adoptionSettled(fx.live.map((s) => s.id), now);
    return {
      ...fx,
      at: (t: number) => (now = t),
      adopt: () => fx.live.push(...spared.splice(0)),
    };
  }

  it("starts and revives nothing until the spared runners are adopted, then fills to cap − live", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Restart ${Math.random()}`);
    const { w, started, revived, adopt, at } = await booted(2, product.id);
    const ready = await createTodo(product.id, "waiting", BY_HUMAN);
    await queue([ready.id]);
    const resting = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: "2026-10-10T20:00:00.000Z", why: "the hour", for: "proving" });

    expect(await sweep(w, BOOT)).toEqual([]);
    at(BOOT + 2_000);
    expect(await sweep(w, BOOT + 2_000)).toEqual([]);

    // Both runners said hello: two live under a cap of 2 leaves no headroom.
    adopt();
    expect(await sweep(w, BOOT + 2_000)).toEqual([]);
    expect(started).toEqual([]);
    expect(revived).toEqual([]);

    await setLocalCeiling(3);
    await sweep(w, BOOT + 2_000);
    expect(revived).toEqual([resting.ref]);
    expect(started).toEqual([]);
  });

  it("settles once the grace has run, with a runner that never said hello", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Restart grace ${Math.random()}`);
    const { w, started, at } = await booted(1, product.id);
    const ready = await createTodo(product.id, "waiting", BY_HUMAN);
    await queue([ready.id]);
    // A cell agent's poll at boot: the route is up, so the grace is the usual one.
    routeHeard(BOOT);

    at(BOOT + GRACE - 1);
    expect(await sweep(w, BOOT + GRACE - 1)).toEqual([]);
    at(BOOT + GRACE);
    await sweep(w, BOOT + GRACE);
    expect(started).toEqual([ready.ref]);
  });

  // AFK-5764: a leader nothing can reach yet holds on until something does, or ten minutes.
  it("holds on past the grace while nothing has reached the server", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Restart unheard ${Math.random()}`);
    const { w, started, at } = await booted(1, product.id);
    const ready = await createTodo(product.id, "waiting", BY_HUMAN);
    await queue([ready.id]);

    at(BOOT + GRACE);
    expect(await sweep(w, BOOT + GRACE)).toEqual([]);
    at(BOOT + ADOPT_DEAF_MS - 1);
    expect(await sweep(w, BOOT + ADOPT_DEAF_MS - 1)).toEqual([]);
    at(BOOT + ADOPT_DEAF_MS);
    await sweep(w, BOOT + ADOPT_DEAF_MS);
    expect(started).toEqual([ready.ref]);
  });

  it("holds a tick whose survey read the live list before the runners' hello (AFK-1341)", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Restart, adopted mid-tick ${Math.random()}`);
    const fx = await booted(2, product.id);
    const ready = await createTodo(product.id, "waiting", BY_HUMAN);
    await queue([ready.id]);
    const resting = await createTodo(product.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: "2026-10-10T20:00:00.000Z", why: "the hour", for: "proving" });
    // The survey reads the list before either runner's hello; both are
    // adopted before the hold is asked, so a fresh read would find them.
    let reads = 0;
    fx.w.liveSessions = () => {
      const read = [...fx.live];
      if (reads++ === 0) fx.adopt();
      return read;
    };
    fx.w.adoptionSettled = (ids?: string[]) => adoptionSettled(ids ?? fx.live.map((s) => s.id), BOOT);

    expect(await sweep(fx.w, BOOT + 2_000)).toEqual([]);
    expect(fx.started).toEqual([]);
    expect(fx.revived).toEqual([]);

    // The re-tick reads both adopted: two live under a cap of 2.
    expect(await sweep(fx.w, BOOT + 3_000)).toEqual([]);
    expect(fx.started).toEqual([]);
    expect(fx.revived).toEqual([]);
  });

  it("ticks at once on a boot with no spared runners", async () => {
    await setLocalCeiling(2);
    const product = await createProduct(`Restart, none spared ${Math.random()}`);
    const { w, started } = await booted(0, product.id);
    const ready = await createTodo(product.id, "waiting", BY_HUMAN);
    await queue([ready.id]);

    await sweep(w, BOOT);
    expect(started).toEqual([ready.ref]);
  });
});

describe("the pace (AFK-1187)", () => {
  async function paced(perDay: number | null) {
    const product = await createProduct(`Paced ${Math.random()}`);
    if (perDay !== null) await setPace(product.id, perDay);
    return product;
  }
  /** A todo that spent `usd` today, its Do's spend at now. */
  async function spent(todoId: string, usd: number) {
    const s = await createSession("todo", todoId, "Do", "do");
    await recordSpend({ source: "session", costUsd: usd, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
  }

  it("holds nothing on a product with no pace chosen", async () => {
    const product = await paced(null);
    const todos = [await createTodo(product.id, "a", BY_HUMAN), await createTodo(product.id, "b", BY_HUMAN)];
    await queue(todos.map((t) => t.id));
    await spent(todos[0].id, 500);
    const { w, started } = world();
    expect((await queueStatus(w)).products.find((p) => p.productId === product.id)).toMatchObject({ paceHold: null });
    await sweep(w);
    expect(started).toEqual(refs(todos));
  });

  it("starts Dos side by side while the week has room, however much they burn an hour (AFK-3595)", async () => {
    // $5 a day is under a dollar an hour, which one todo burns past on its own: only spend holds a start now.
    const product = await paced(5);
    const todos = [await createTodo(product.id, "a", BY_HUMAN), await createTodo(product.id, "b", BY_HUMAN)];
    await queue(todos.map((t) => t.id));
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual(expect.arrayContaining(refs(todos)));
  });

  it("starts nothing new once the seven days' spend reaches a week at the pace, but an incident spends from its reserve", async () => {
    const product = await paced(20);
    const [done, next, fire] = [
      await createTodo(product.id, "done", BY_HUMAN),
      await createTodo(product.id, "next", BY_HUMAN),
      await createTodo(product.id, "fire", BY_HUMAN),
    ];
    await queue([next.id]);
    await spent(done.id, 140);
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    // Overview's tile reads why (AFK-1266).
    const mine = (await queueStatus(w)).products.find((p) => p.productId === product.id);
    expect(mine).toMatchObject({ next: { ref: next.ref }, paceHold: "the last 7 days spent $140, a week at $20 a day" });
    // 15% of a week at $20 is $21: an incident starts past the week's stop.
    await setTodoIncident(BY_PLATFORM, fire.id, "the line is down");
    await sweep(w);
    expect(started).toEqual([fire.ref]);
    // Once incidents have spent the reserve, the next one waits under the pace.
    await spent(fire.id, 21);
    await setTodoState(BY_PLATFORM, fire.id, "closed", "done");
    const again = await createTodo(product.id, "fire again", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, again.id, "down again");
    const later = world();
    await sweep(later.w);
    expect(later.started).toEqual([]);
  });

  it("counts what a product spends on no todo, an exploration's say, against its pace (AFK-1946)", async () => {
    const product = await paced(20);
    const next = await createTodo(product.id, "next", BY_HUMAN);
    await queue([next.id]);
    const explore = await createSession("product", product.id, "Explore");
    await recordSpend({ source: "session", costUsd: 140, sessionId: explore.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([]);
    expect((await queueStatus(w)).products.find((p) => p.productId === product.id)).toMatchObject({
      paceHold: "the last 7 days spent $140, a week at $20 a day",
    });
  });

  it("rolls its window over seven days: a day ago still holds, eight days ago holds nothing, whatever the day (AFK-3595)", async () => {
    const hoursAgo = async (h: number) => {
      const product = await paced(20);
      const [old, next] = [await createTodo(product.id, "old", BY_HUMAN), await createTodo(product.id, "next", BY_HUMAN)];
      await queue([next.id]);
      const s = await createSession("todo", old.id, "Do", "do");
      await recordSpend({ source: "session", costUsd: 500, sessionId: s.id, at: new Date(Date.now() - h * 3_600_000).toISOString() });
      return next;
    };
    const recent = await hoursAgo(25);
    const old = await hoursAgo(8 * 24);
    invalidatePaceSpend();
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([old.ref]);
    expect(started).not.toContain(recent.ref);
  });

  it("gives upkeep one start in four, counting starts rather than dollars, where roadmap Dos close fast (AFK-1325)", async () => {
    // One slot, and the roadmap's Dos close fast: by the old count of what was
    // on Activity, nothing ever is, so the roadmap's head kept starting first.
    await setLocalCeiling(1);
    const product = await paced(1000);
    const explore = await createSession("product", product.id, "Explore");
    const doer = await createSession("product", product.id, "Some Do", "do");
    const roadmap: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 4; i++) roadmap.push(await createTodo(product.id, `r${i}`, { creator: "agent", sessionId: explore.id }));
    await inOneEpic(product.id, roadmap);
    const upkeep = await createTodo(product.id, "u", { creator: "agent", sessionId: doer.id });
    await queue([...roadmap.map((t) => t.id), upkeep.id]);
    expect((await readOrders()).byProduct.get(product.id)!.rowOf.get(upkeep.id)).toBe("upkeep");
    // Three roadmap Dos started and closed today, however little they spent: upkeep's turn is next.
    for (const t of roadmap.slice(0, 3)) {
      await spent(t.id, 0.5);
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
    }
    const { w, started } = world();
    await sweep(w);
    expect(started).toEqual([upkeep.ref]);
    await setLocalCeiling(4);
  });

  it("replays 18 Oct: after a roadmap-only run, upkeep gets one start and then one in four, and the schedule's first is each next start (AFK-1325)", async () => {
    await setLocalCeiling(1);
    const product = await paced(1000);
    const explore = await createSession("product", product.id, "Explore");
    const doer = await createSession("product", product.id, "Some Do", "do");
    const roadmap: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 48; i++) roadmap.push(await createTodo(product.id, `r${i}`, { creator: "agent", sessionId: explore.id }));
    await inOneEpic(product.id, roadmap);
    await queue([roadmap[0].id]);
    // Overnight: 39 roadmap Dos started and closed while upkeep's order was empty.
    for (const t of roadmap.slice(0, 39)) {
      await createSession("todo", t.id, "Do", "do");
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
    }
    // In the morning the Delivery lead fills upkeep's order.
    const upkeep: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 4; i++) upkeep.push(await createTodo(product.id, `u${i}`, { creator: "agent", sessionId: doer.id }));
    await queue(upkeep.map((t) => t.id));
    const { w, started, live, end } = world();
    const lanes: string[] = [];
    for (let i = 0; i < 9; i++) {
      // The schedule lists first what the sweep starts next.
      const schedule = await startsOf(product.id);
      await sweep(w);
      const ref = started[started.length - 1];
      expect(schedule.order[0]).toBe(ref);
      expect(schedule.next).toBe(ref);
      lanes.push(upkeep.some((t) => t.ref === ref) ? "U" : "R");
      // It closes fast, freeing the slot.
      const t = [...roadmap, ...upkeep].find((x) => x.ref === ref)!;
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await setTodoOnActivity(BY_PLATFORM, t.id, false);
      end(live[live.length - 1].id);
    }
    expect(lanes.join("")).toBe("URRRURRRU");
    await setLocalCeiling(4);
  });

  it("replays 19 Oct: at 20% with the roadmap's five heads blocked on work under way, the starts go four roadmap to one upkeep, and the schedule names each next (AFK-1421)", async () => {
    await setLocalCeiling(1);
    const product = await paced(1000);
    await setUpkeepShare(product.id, 20);
    const explore = await createSession("product", product.id, "Explore");
    const other = await createSession("product", product.id, "Another explore");
    const doer = await createSession("product", product.id, "Some Do", "do");
    // Two needs under way on Activity since the day before.
    const underWay = [await createTodo(product.id, "w0", { creator: "agent", sessionId: other.id }), await createTodo(product.id, "w1", { creator: "agent", sessionId: other.id })];
    // A row's oldest filed starts first (AFK-2910), so the heads are filed before the work behind.
    const heads: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 5; i++) heads.push(await createTodo(product.id, `h${i}`, { creator: "agent", sessionId: explore.id }));
    const behind: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 10; i++) behind.push(await createTodo(product.id, `r${i}`, { creator: "agent", sessionId: explore.id }));
    await inOneEpic(product.id, [...heads, ...behind]);
    await inOneEpic(product.id, underWay, "Under way");
    const upkeep: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < 6; i++) upkeep.push(await createTodo(product.id, `u${i}`, { creator: "agent", sessionId: doer.id }));
    await queue([heads[0].id, underWay[0].id, ...upkeep.map((t) => t.id)]);
    for (const t of underWay) await setTodoOnActivity(BY_PLATFORM, t.id, true);
    for (const [i, t] of heads.entries()) await addTodoNeed(BY_PLATFORM, t.id, underWay[i < 2 ? 0 : 1].id);
    const { w, started, live, end } = world();
    const lanes: string[] = [];
    const blocked = new Set(heads.map((t) => t.ref));
    for (let i = 0; i < 10; i++) {
      const schedule = await startsOf(product.id);
      await sweep(w);
      const ref = started[started.length - 1];
      // The schedule's next, and its first todo that can start, are the sweep's next start.
      expect(schedule.next).toBe(ref);
      expect(schedule.order.find((r) => !blocked.has(r))).toBe(ref);
      lanes.push(upkeep.some((t) => t.ref === ref) ? "U" : "R");
      const t = [...behind, ...upkeep].find((x) => x.ref === ref)!;
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
      await setTodoOnActivity(BY_PLATFORM, t.id, false);
      end(live[live.length - 1].id);
    }
    expect(lanes.join("")).toBe("RRRRURRRRU");
    await setLocalCeiling(4);
  });
});

/*
 * AFK-1274: what the status bar's Held pill flags, read off the holds the
 * sweep decides. A cell paused or over its ceiling, an
 * account at its limit, work waiting for an account its owner may use, and
 * nothing working while work waits for a ceiling of 0 or every pace spent.
 * Never a cell that is only full.
 */
describe("what holds work back (AFK-1274)", () => {
  const NOW = Date.parse("2026-10-06T11:45:00.000Z");
  async function waiting(n = 1) {
    const product = await createProduct(`Held ${Math.random()}`);
    const todos = [];
    for (let i = 0; i < n; i++) todos.push(await createTodo(product.id, `w${i}`, BY_HUMAN));
    await queue(todos.map((t) => t.id));
    return { product, todos };
  }
  const kinds = async (w: SweepWorld, now?: number) => (await queueStatus(w, now)).held.map((f) => f.kind);

  it("flags nothing for a cell that is only full", async () => {
    await waiting(3);
    const { w } = world();
    await setLocalCeiling(2);
    await sweep(w);
    expect(await kinds(w)).toEqual([]);
  });

  /* AFK-4027: an incident the sweep passed over is named, even where only a full cell holds it. */
  it("flags each incident the sweep passed over, oldest mark first, a full cell included, and drops it once it starts", async () => {
    const { product, todos } = await waiting(3);
    const [first, second] = [todos[1], todos[2]];
    await setTodoIncident(BY_PLATFORM, first.id, "The board is down");
    await setTodoIncident(BY_PLATFORM, second.id, "Every landing fails");
    const { w } = world();
    await setLocalCeiling(0);
    await sweep(w);
    const flags = (await queueStatus(w)).held.filter((f) => f.kind === "incident");
    const marked = [(await getTodo(first.id))!.incidentAt!, (await getTodo(second.id))!.incidentAt!];
    expect(flags).toEqual([
      { kind: "incident", ref: first.ref, slug: product.slug, markedAt: marked[0], line: expect.stringContaining("its ceiling is 0") },
      { kind: "incident", ref: second.ref, slug: product.slug, markedAt: marked[1], line: expect.stringContaining("its ceiling is 0") },
    ]);
    // Room for one: the first starts and leaves the pill, the second waits on a cell that is only full.
    await setLocalCeiling(1);
    await sweep(w);
    const after = (await queueStatus(w)).held;
    expect(after.map((f) => f.kind === "incident" && f.ref)).toEqual([second.ref]);
    expect(after[0]).toMatchObject({ line: expect.stringMatching(/Do slots are in use/) });
    await setTodoIncident(BY_PLATFORM, second.id, null);
    expect((await queueStatus(w)).held).toEqual([]);
  });

  it("flags a paused cell with who paused it, how hard, and what waits", async () => {
    await waiting(2);
    const { w } = world();
    await pauseCell(LOCAL_CELL_ID, "todos", "Laurence Hartgill", pauseActs([]).a);
    await sweep(w);
    const cell = (await localCell())!;
    expect((await queueStatus(w)).held).toEqual([
      { kind: "paused", cell: cell.name, by: "Laurence Hartgill", at: cell.pause!.at, strength: "todos", live: 0, waiting: 2 },
    ]);
  });

  it("flags a cell over its ceiling, how many against what", async () => {
    const { w, hand } = world();
    for (const t of (await waiting(2)).todos) await hand(t.id);
    await setLocalCeiling(1);
    const cell = (await localCell())!;
    expect((await queueStatus(w)).held).toEqual([{ kind: "over", cell: cell.name, live: 2, ceiling: 1 }]);
  });

  it("flags an account at its weekly limit with the work it holds and when it resets", async () => {
    const n = Math.random();
    const client = await createClient(`Capped ${n}`);
    const account = await createAccount(`Capped ${n}`, `/tokens/capped-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Capped ${n}`, { clientId: client.id });
    const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization: 1 });
    await recordLimitReading({ accountId: "default", window: "seven_day", resetsAt, utilization: 0.1 });
    const [a, b] = [await createTodo(product.id, "a", BY_HUMAN), await createTodo(product.id, "b", BY_HUMAN)];
    await queue([a.id, b.id]);
    const { w } = world();
    await sweep(w);
    expect((await queueStatus(w)).held).toContainEqual({
      kind: "account",
      account: account.name,
      stop: null,
      resetsAt,
      refs: expect.arrayContaining([a.ref, b.ref]),
    });
    await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt, utilization: 0.1 });
    await clearOrders();
  });

  it("flags a paid account stopped on money, saying how", async () => {
    const n = Math.random();
    const client = await createClient(`Broke ${n}`);
    const account = await createAccount(`Broke API ${n}`, `/tokens/broke-${n}.json`, { provider: "anthropic" });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Broke ${n}`, { clientId: client.id });
    await markProviderStop(account.id, "Credit balance is too low.");
    const todo = await createTodo(product.id, "t", BY_HUMAN);
    await queue([todo.id]);
    const { w } = world();
    await sweep(w);
    expect((await queueStatus(w)).held).toContainEqual({
      kind: "account",
      account: account.name,
      stop: `${account.name}'s provider stopped it: Credit balance is too low.`,
      resetsAt: null,
      refs: [todo.ref],
    });
    await clearProviderStop(account.id);
  });

  it("flags work waiting for an account its owner may use, with its client", async () => {
    const n = Math.random();
    const client = await createClient(`Owned ${n}`);
    const product = await createProduct(`Owned ${n}`, { clientId: client.id });
    const held = await createTodo(product.id, "held", BY_HUMAN);
    await queue([held.id]);
    const { w } = world();
    w.accountHold = async (t) => (t.id === held.id ? "needs an account its owner may use" : null);
    await sweep(w);
    expect((await queueStatus(w)).held).toContainEqual({
      kind: "holder",
      refs: [held.ref],
      clients: [{ name: client.name, slug: client.slug }],
    });
  });

  it("flags a pinned todo under its own account's stop, never its pool's or the holder's (AFK-7264)", async () => {
    const n = Math.random();
    const client = await createClient(`Pinned ${n}`);
    const pooled = await createAccount(`Pooled ${n}`, `/tokens/pooled-${n}.token`);
    const pin = await createAccount(`Pin API ${n}`, `/tokens/pin-${n}.json`, { provider: "anthropic" });
    await setPool({ kind: "client", id: client.id }, [{ accountId: pooled.id }]);
    await setAccountShare(pin.id, client.id, 1);
    const product = await createProduct(`Pinned ${n}`, { clientId: client.id });
    const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    await recordLimitReading({ accountId: pooled.id, window: "seven_day", resetsAt, utilization: 0.1 });
    const [pinned, plain] = [await createTodo(product.id, "pinned", BY_HUMAN), await createTodo(product.id, "plain", BY_HUMAN)];
    await setTodoAccount(null, pinned.id, pin.id);
    await queue([pinned.id, plain.id]);
    const { w } = world();
    w.accountHolds = (pools) => async (t) => await todoAccountHold(t, undefined, pools);

    // The pin stopped while its pool has room: its own account's flag, naming it, and no holder flag.
    await markProviderStop(pin.id, "Credit balance is too low.");
    let held = (await queueStatus(w)).held;
    expect(held).toContainEqual({ kind: "account", account: pin.name, stop: `${pin.name}'s provider stopped it: Credit balance is too low.`, resetsAt: null, refs: [pinned.ref] });
    expect(held.filter((f) => f.kind === "holder")).toEqual([]);
    await clearProviderStop(pin.id);

    // The pool wholly held while the pin has room: the pool's flag holds the plain todo alone.
    await recordLimitReading({ accountId: pooled.id, window: "seven_day", resetsAt, utilization: 1 });
    held = (await queueStatus(w)).held;
    const pool = held.find((f) => f.kind === "account" && f.account === pooled.name);
    expect(pool).toMatchObject({ refs: [plain.ref] });
    expect(held.some((f) => "refs" in f && f.refs.includes(pinned.ref))).toBe(false);
    await recordLimitReading({ accountId: pooled.id, window: "seven_day", resetsAt, utilization: 0.1 });
    await clearOrders();
  });

  it("flags a seat or subscription at a ceiling as at its ceiling, and a spent seat as out of credits, pooled or pinned (AFK-10677)", async () => {
    const n = Math.random();
    const client = await createClient(`Seat ${n}`);
    const seat = await createAccount(`Seat ${n}`, `/nowhere/seat-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
    const sub = await createAccount(`Sub ${n}`, `/tokens/sub-${n}.token`);
    await setAccountShare(sub.id, client.id, 1);
    await setAccountShare(seat.id, client.id, 1);
    await setPool({ kind: "client", id: client.id }, [{ accountId: seat.id, stopAt: 98 }]);
    const product = await createProduct(`Seat ${n}`, { clientId: client.id });
    const resetsAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    await recordLimitReading({ accountId: seat.id, window: "monthly_credits", resetsAt, utilization: 0.98, credits: { used: 980, limit: 1000 } });
    const [pooled, pinned] = [await createTodo(product.id, "pooled", BY_HUMAN), await createTodo(product.id, "pinned", BY_HUMAN)];
    await setTodoAccount(null, pinned.id, sub.id);
    await queue([pooled.id, pinned.id]);
    const { w } = world();
    w.accountHolds = (pools) => async (t) => await todoAccountHold(t, undefined, pools);
    const flagOf = (held: Awaited<ReturnType<typeof queueStatus>>["held"], name: string) => held.find((f) => f.kind === "account" && f.account === name);

    // The seat at its 98% ceiling: a ceiling, and never a week.
    expect(flagOf((await queueStatus(w)).held, seat.name)).toEqual({ kind: "account", account: seat.name, stop: null, limit: "ceiling", resetsAt, refs: [pooled.ref] });

    // Out of credits: its usage-limit stamp holds it, named as credits rather than a stop.
    const until = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    await markUsageLimit(seat.id, until);
    expect(flagOf((await queueStatus(w)).held, seat.name)).toEqual({ kind: "account", account: seat.name, stop: null, limit: "credits", resetsAt: until, refs: [pooled.ref] });
    // A stamp with a reason of its own, such as a cloud lock, says its reason rather than credits.
    await markUsageLimit(seat.id, until, `${seat.name}'s cloud config is locked`);
    expect(flagOf((await queueStatus(w)).held, seat.name)).toEqual({ kind: "account", account: seat.name, stop: `${seat.name}'s cloud config is locked`, resetsAt: null, refs: [pooled.ref] });
    await clearUsageLimit(seat.id);

    // A subscription at its ceiling in the pool reads alike. A pinned account has no ceiling, so a todo
    // pinned to the subscription waits only on its full week, which keeps the week.
    await setPool({ kind: "client", id: client.id }, [{ accountId: sub.id, stopAt: 90 }]);
    await recordLimitReading({ accountId: sub.id, window: "seven_day", resetsAt, utilization: 0.95 });
    expect(flagOf((await queueStatus(w)).held, sub.name)).toEqual({ kind: "account", account: sub.name, stop: null, limit: "ceiling", resetsAt, refs: [pooled.ref] });
    await recordLimitReading({ accountId: sub.id, window: "seven_day", resetsAt, utilization: 1 });
    expect((await queueStatus(w)).held).toContainEqual({ kind: "account", account: sub.name, stop: null, resetsAt, refs: [pinned.ref] });
    // And a todo pinned to the seat, out of credits, as the pool's flag says it.
    await setTodoAccount(null, pinned.id, seat.id);
    await markUsageLimit(seat.id, until);
    expect((await queueStatus(w)).held).toContainEqual({ kind: "account", account: seat.name, stop: null, limit: "credits", resetsAt: until, refs: [pinned.ref] });
    await clearUsageLimit(seat.id);
    await recordLimitReading({ accountId: sub.id, window: "seven_day", resetsAt, utilization: 0.1 });
    await clearOrders();
  });

  it("flags a ceiling of 0 while work waits and nothing works", async () => {
    await waiting(2);
    const { w } = world();
    await setLocalCeiling(0);
    await sweep(w);
    const cell = (await localCell())!;
    expect((await queueStatus(w)).held).toEqual([{ kind: "no-room", cell: cell.name, waiting: 2 }]);
  });

  it("flags every waiting product's pace spent only while nothing works", async () => {
    const product = await createProduct(`Spent ${Math.random()}`);
    await setPace(product.id, 20);
    const [done, next] = [await createTodo(product.id, "done", BY_HUMAN), await createTodo(product.id, "next", BY_HUMAN)];
    await queue([next.id]);
    const s = await createSession("todo", done.id, "Do", "do");
    await recordSpend({ source: "session", costUsd: 140, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    const { w, hand } = world();
    await sweep(w);
    expect((await queueStatus(w)).held).toEqual([{ kind: "pace", waiting: 1 }]);
    // Another product's Do running: the pace holds its own starts, and that is the Roadmap's.
    await hand((await createTodo((await createProduct(`Busy ${Math.random()}`)).id, "busy", BY_HUMAN)).id);
    expect((await queueStatus(w)).held).toEqual([]);
  });
});

/*
 * AFK-1230: a subscription a turn found out of usage holds its clients' work
 * until the reset its stamp names, whichever window ran out, and at the
 * reset the sweep lifts the stamp, revives its Dos as due rests and tells
 * anything else the window has reset.
 */
describe("a subscription out of usage", () => {
  it("holds its due rests until the reset, then lifts the stamp, revives them and wakes the rest", async () => {
    const n = Math.random();
    const client = await createClient(`Out ${n}`);
    const account = await createAccount(`Out ${n}`, `/tokens/out-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Out ${n}`, { clientId: client.id });
    const reset = Date.now() + 3_600_000;
    const until = new Date(reset).toISOString();
    await markUsageLimit(account.id, until);
    const todo = await createTodo(product.id, "paused", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    // Due already, as a rest written before the stamp moved would be.
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "waits on its usage window", for: "blocked" });
    await markSessionLimited(doRow.id, account.id, until);
    const role = await createSession("product", product.id, "Look");
    await markSessionLimited(role.id, account.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id, name) => {
      woken.push(`${id} ${name}`);
      await clearSessionLimited(id);
      return true;
    };

    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect((await getAccount(account.id))!.usageLimit?.until).toBeTruthy();

    await sweep(w, reset + 60_000);
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${account.name}`]);
    expect((await listLimitedSessions()).filter((s) => s.limitedAccountId === account.id)).toEqual([]);
  });
});

/*
 * AFK-6299: Anthropic reset the account days before its stamp said: the
 * usage turn's own reading lifts the stamp, and the next tick revives the
 * Do resting on the window and tells anything else it has reset.
 */
describe("a subscription Anthropic resets early", () => {
  it("revives its resting Do and wakes the rest on the tick after a usage turn lifts its stamp", async () => {
    const n = Math.random();
    const client = await createClient(`Early ${n}`);
    const account = await createAccount(`Early ${n}`, `/tokens/early-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Early ${n}`, { clientId: client.id });
    const until = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await markUsageLimit(account.id, until);
    const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${account.name}'s usage window`, for: "blocked" });
    await markSessionLimited(doRow.id, account.id, until);
    const role = await createSession("product", product.id, "Look");
    await markSessionLimited(role.id, account.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id, name) => {
      woken.push(`${id} ${name}`);
      await clearSessionLimited(id);
      return true;
    };

    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);

    expect(await liftEarlyReset((await getAccount(account.id))!, { succeeded: true, refused: false, utilizations: [0.02, 0.4] })).toBe(true);
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${account.name}`]);
    expect((await listLimitedSessions()).filter((s) => s.limitedAccountId === account.id)).toEqual([]);
  });
});

/*
 * AFK-8299: a Kiro seat Kiro refused for its month holds its work until the
 * month resets, but a person's Check after a raise lifts the seat's stamp
 * sooner, and frees its sessions (`freeWindowMarks`, AFK-6299's): they come
 * back on the next tick. A subscription's stamp merely cleared, as a turn
 * that ran clears it, leaves its marks to their reset.
 */
describe("a Kiro seat's credits stamp lifted before its reset", () => {
  async function aMonthWait(provider: "kiro" | "subscription") {
    const n = Math.random();
    const client = await createClient(`Month ${n}`);
    const account = await createAccount(`Seat ${n}`, `/tokens/seat-${n}.token`, provider === "kiro" ? { provider, providerSettings: { region: "eu-central-1" } } : {});
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Month ${n}`, { clientId: client.id });
    const until = new Date(Date.now() + 12 * 86_400_000).toISOString();
    await markUsageLimit(account.id, until);
    const todo = await createTodo(product.id, "resting on the month", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${account.name}'s credits, until Tue 1 Dec 00:00`, for: "blocked" });
    await markSessionLimited(doRow.id, account.id, until);
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    await markSessionLimited(role.id, account.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id, name, movedTo) => {
      woken.push(`${id} ${name} → ${movedTo ?? "-"}`);
      await clearSessionLimited(id);
      return true;
    };
    return { account, until, todo, doRow, role, woken, w, revived };
  }
  const marksOf = async (...ids: string[]) => (await listLimitedSessions()).filter((s) => ids.includes(s.id)).map((s) => s.id);

  it("holds them while the stamp stands, and revives the Do and wakes the role on the first tick after it lifts", async () => {
    const { account, until, todo, doRow, role, woken, w, revived } = await aMonthWait("kiro");
    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect(await marksOf(doRow.id, role.id)).toHaveLength(2);
    // A person's Check after a raise: its reading lifts the stamp, by hand.
    const { recordCreditsReading } = await import("./kiro-credits");
    await recordCreditsReading((await getAccount(account.id))!, { used: 319.74, limit: null, resetsAt: until }, Date.now(), true);
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${account.name} → -`]);
    expect(await marksOf(doRow.id, role.id)).toEqual([]);
  });

  it("leaves a subscription's marks to their reset", async () => {
    const { account, todo, doRow, role, woken, w, revived } = await aMonthWait("subscription");
    await clearUsageLimit(account.id);
    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect(await marksOf(doRow.id, role.id)).toHaveLength(2);
    expect((await getTodo(todo.id))!.restAt).not.toBeNull();
  });
});

/*
 * AFK-2657: a client moved off a spent subscription had its Dos rest, and
 * its roles wait, until the old account's reset. The sweep reads the
 * account in effect every tick, so a move is followed whichever way it was
 * made.
 */
describe("a subscription out of usage, once the account in effect changes", () => {
  async function aWindowWait(opts: { clientAccount: boolean }) {
    const n = Math.random();
    const client = await createClient(`Moved ${n}`);
    const old = opts.clientAccount ? await createAccount(`Old ${n}`, `/tokens/old-${n}.token`) : await defaultAccount();
    if (opts.clientAccount) await setPool({ kind: "client", id: client.id }, [{ accountId: old.id }]);
    const fresh = await createAccount(`New ${n}`, `/tokens/new-${n}.token`);
    const product = await createProduct(`Moved ${n}`, { clientId: client.id });
    const reset = Date.now() + 5 * 3_600_000;
    const until = new Date(reset).toISOString();
    await markUsageLimit(old.id, until);
    const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    // As `restOnUsageWindow` writes it: the rest at the mark's reset.
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${old.name}'s usage window, until 17:00`, for: "blocked" });
    await markSessionLimited(doRow.id, old.id, until);
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    await markSessionLimited(role.id, old.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id, name, movedTo) => {
      woken.push(`${id} ${name} → ${movedTo ?? "-"}`);
      await clearSessionLimited(id);
      return true;
    };
    return { client, old, fresh, product, reset, until, todo, doRow, role, woken, w, revived };
  }
  const marksOf = async (...ids: string[]) => (await listLimitedSessions()).filter((s) => ids.includes(s.id)).map((s) => s.id);

  it("waits until the reset where nothing moved, exactly as before", async () => {
    const { todo, doRow, role, woken, w, revived } = await aWindowWait({ clientAccount: true });
    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect(await marksOf(doRow.id, role.id)).toHaveLength(2);
    expect((await getTodo(todo.id))!.restAt).not.toBeNull();
  });

  it("revives the Do and wakes the role on the first tick after the client's account changes", async () => {
    const { client, old, fresh, todo, doRow, role, woken, w, revived } = await aWindowWait({ clientAccount: true });
    await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${old.name} → ${fresh.name}`]);
    expect(await marksOf(doRow.id, role.id)).toEqual([]);
  });

  it("revives them once the default account changes, for a client with none", async () => {
    const { old, fresh, todo, role, woken, w, revived } = await aWindowWait({ clientAccount: false });
    try {
      await setPool({ kind: "all" }, [{ accountId: fresh.id }]);
      await sweep(w);
      expect(revived).toEqual([todo.ref]);
      expect(woken).toEqual([`${role.id} ${old.name} → ${fresh.name}`]);
    } finally {
      await setPool({ kind: "all" }, [{ accountId: old.id }]);
      await clearUsageLimit(old.id);
    }
  });

  it("revives them once the product moves to a client on another account", async () => {
    const { old, fresh, product, todo, role, woken, w, revived } = await aWindowWait({ clientAccount: true });
    const other = await createClient(`Elsewhere ${Math.random()}`);
    await setPool({ kind: "client", id: other.id }, [{ accountId: fresh.id }]);
    await updateProduct(product.id, { clientId: other.id });
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${old.name} → ${fresh.name}`]);
  });

  it("still waits where the new account is at a limit too, and wakes when its pool's first account comes back (AFK-2754)", async () => {
    const { client, fresh, todo, doRow, role, woken, w, revived } = await aWindowWait({ clientAccount: true });
    const back = new Date(Date.now() + 3_600_000).toISOString();
    await markUsageLimit(fresh.id, back);
    await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect(await marksOf(doRow.id, role.id)).toHaveLength(2);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(back));
  });

  it("leaves a rest that is no longer the window's alone", async () => {
    const { client, fresh, todo, doRow, w, revived } = await aWindowWait({ clientAccount: true });
    const later = new Date(Date.now() + 9 * 3_600_000).toISOString();
    await setTodoRest(BY_PLATFORM, todo.id, { at: later, why: "a quiet hour", for: "blocked" });
    await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
    await sweep(w);
    expect(revived).toEqual([]);
    expect(await marksOf(doRow.id)).toEqual([]);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(later));
  });
});

/*
 * AFK-7651: a Do's window rest stood until the old reset once its mark was
 * lifted, whichever path lifted it. Its newest `account_limited` event
 * stands in for the mark, so the rest follows the pick as a marked one does.
 */
describe("a window rest whose mark was lifted", () => {
  async function aClearedWait(pool: "spent and spare" | "spent alone") {
    const n = Math.random();
    const client = await createClient(`Cleared ${n}`);
    const spent = await createAccount(`Spent ${n}`, `/tokens/spent-${n}.token`);
    const spare = await createAccount(`Spare ${n}`, `/tokens/spare-${n}.token`);
    await setPool({ kind: "client", id: client.id }, pool === "spent alone" ? [{ accountId: spent.id }] : [{ accountId: spent.id }, { accountId: spare.id }]);
    const product = await createProduct(`Cleared ${n}`, { clientId: client.id });
    const until = new Date(Date.now() + 4 * 86_400_000).toISOString();
    const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    // As `noteUsageLimit` and `restOnUsageWindow` write them.
    await markUsageLimit(spent.id, until);
    await markSessionLimited(doRow.id, spent.id, until);
    await appendSessionEvent(doRow.id, LIMITED_EVENT, { accountId: spent.id, account: spent.name, until, line: "waits on its usage window" });
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${spent.name}'s usage window, until Fri 08:00`, for: "blocked" });
    // The `clear` path, as a turn of no turns took it (AFK-7230's Do): the account's stamp and the Do's mark both go.
    const face = { id: doRow.id, account: spent, usageLimited: null, record: async () => ({}) };
    await new SessionAccount(face as never).noteAccountAuth({ kind: null, status: null, stamp: "clear", retry: false, line: null });
    expect((await listLimitedSessions()).some((s) => s.id === doRow.id)).toBe(false);
    return { spent, spare, until, todo, doRow };
  }

  it("brings the rest forward and revives the Do on the next tick where the pool has an account with room", async () => {
    const { todo } = await aClearedWait("spent and spare");
    const { w, revived } = world();
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("revives it on the pool's other account where the spent one is stamped again", async () => {
    const { spent, until, todo } = await aClearedWait("spent and spare");
    await markUsageLimit(spent.id, until);
    const { w, revived } = world();
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("revives it on the account it was marked on once nothing holds that account", async () => {
    const { todo } = await aClearedWait("spent alone");
    const { w, revived } = world();
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
  });

  it("leaves the rest until the reset where the pool still holds only the limited account", async () => {
    const { spent, until, todo } = await aClearedWait("spent alone");
    await markUsageLimit(spent.id, until);
    const { w, revived } = world();
    await sweep(w);
    expect(revived).toEqual([]);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(until));
  });

  it("leaves the rest of a Do whose scope can't be read, and still brings another forward (AFK-13269)", async () => {
    const unread = await aClearedWait("spent and spare");
    const read = await aClearedWait("spent and spare");
    const scopeOf = await import("./scope-of");
    const real = scopeOf.scopeOfSession;
    const failing = vi.spyOn(scopeOf, "scopeOfSession").mockImplementation(async (id: string) => {
      if (id === unread.doRow.id) throw new Error("the store went away");
      return await real(id);
    });
    try {
      const { w, revived } = world();
      await sweep(w);
      expect(revived).toEqual([read.todo.ref]);
      expect(Date.parse((await getTodo(unread.todo.id))!.restAt!)).toBe(Date.parse(unread.until));
    } finally {
      failing.mockRestore();
    }
  });

  it("leaves a rest that is no longer the window's alone", async () => {
    const { todo } = await aClearedWait("spent and spare");
    const later = new Date(Date.now() + 9 * 3_600_000).toISOString();
    await setTodoRest(BY_PLATFORM, todo.id, { at: later, why: "a quiet hour", for: "blocked" });
    const { w, revived } = world();
    await sweep(w);
    expect(revived).toEqual([]);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(later));
  });
});

/*
 * A level's pool (AFK-2754): its work is held only while every account in
 * it is, a session marked on one account comes back on the pool's next, and
 * a wholly held pool's marks wait for the first account that comes back.
 */
describe("a pool of accounts (AFK-2754)", () => {
  async function aPool(n = Math.random()) {
    const client = await createClient(`Pooled ${n}`);
    const spent = await createAccount(`Spent ${n}`, `/tokens/spent-${n}.token`);
    const spare = await createAccount(`Spare ${n}`, `/tokens/spare-${n}.token`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: spent.id }, { accountId: spare.id }]);
    const product = await createProduct(`Pooled ${n}`, { clientId: client.id });
    return { client, spent, spare, product };
  }

  it("starts work while any account in its pool has room, and holds it only once every one is held", async () => {
    const { spent, spare, product } = await aPool();
    await markUsageLimit(spent.id, new Date(Date.now() + 3_600_000).toISOString());
    const first = await createTodo(product.id, "starts on the spare", BY_HUMAN);
    await queue([first.id]);
    const one = world();
    await sweep(one.w);
    expect(one.started).toEqual([first.ref]);

    const later = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await markUsageLimit(spare.id, later);
    const second = await createTodo(product.id, "waits for the pool", BY_HUMAN);
    await queue([second.id]);
    const two = world();
    await sweep(two.w);
    expect(two.started).toEqual([]);
    const status = await queueStatus(two.w);
    expect(status.products.find((p) => p.productId === product.id)).toMatchObject({ accountAtLimit: true });
    expect(status.held).toContainEqual(
      expect.objectContaining({ kind: "account", account: spent.name, refs: [second.ref], pool: expect.objectContaining({ size: 2 }) }),
    );
    await clearUsageLimit(spent.id);
    await clearUsageLimit(spare.id);
    await clearOrders();
  });

  it("revives a session marked at its account's limit on the pool's next account on the next tick", async () => {
    const { spent, spare, product } = await aPool();
    const until = new Date(Date.now() + 5 * 3_600_000).toISOString();
    await markUsageLimit(spent.id, until);
    const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${spent.name}'s usage window`, for: "blocked" });
    await markSessionLimited(doRow.id, spent.id, until);
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    await markSessionLimited(role.id, spent.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id, name, movedTo) => {
      woken.push(`${id} ${name} → ${movedTo ?? "-"}`);
      await clearSessionLimited(id);
      return true;
    };
    await sweep(w);
    expect(revived).toEqual([todo.ref]);
    expect(woken).toEqual([`${role.id} ${spent.name} → ${spare.name}`]);
    await clearUsageLimit(spent.id);
  });

  it("keeps a marked session whose whole pool is held marked and untaken, and wakes it when the first account comes back", async () => {
    const { spent, spare, product } = await aPool();
    const until = new Date(Date.now() + 5 * 3_600_000).toISOString();
    const back = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await markUsageLimit(spent.id, until);
    await markUsageLimit(spare.id, back);
    const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${spent.name}'s usage window`, for: "blocked" });
    await markSessionLimited(doRow.id, spent.id, until);
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    await markSessionLimited(role.id, spent.id, until);
    const woken: string[] = [];
    const { w, revived } = world();
    w.wakeLimited = async (id) => {
      woken.push(id);
      return true;
    };
    await sweep(w);
    expect(revived).toEqual([]);
    expect(woken).toEqual([]);
    expect((await listLimitedSessions()).filter((s) => s.id === doRow.id || s.id === role.id)).toHaveLength(2);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(back));
    // Once the spare's stamp has passed, the next tick wakes them on it.
    await clearUsageLimit(spare.id);
    await sweep(w, Date.now());
    expect(woken).toEqual([role.id]);
    await clearUsageLimit(spent.id);
  });
});

/*
 * Fresh readings (AFK-2755): a pooled subscription with work on it whose
 * window was last read more than 15 minutes ago gets one short turn, and no
 * second within 15 minutes, whatever came of the first.
 */
describe("fresh readings for pooled subscriptions (AFK-2755)", () => {
  beforeEach(() => resetReadingRefreshForTests());

  const MIN = 60_000;
  async function readAgo(accountId: string, minutes: number) {
    const at = new Date(Date.now() - minutes * MIN).toISOString();
    const resetsAt = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
    await recordLimitReading({ accountId, at, window: "five_hour", resetsAt, utilization: 0.1 });
    await recordLimitReading({ accountId, at, window: "seven_day", resetsAt, utilization: 0.4 });
  }
  async function aPooledClient(n: number, accounts: { id: string }[]) {
    const client = await createClient(`Fresh ${n}`);
    await setPool({ kind: "client", id: client.id }, accounts.map((a) => ({ accountId: a.id })));
    return await createProduct(`Fresh ${n}`, { clientId: client.id });
  }
  /** A world that counts its usage turns, on the accounts named. */
  function counting(mine: string[]) {
    const one = world();
    const turns: string[] = [];
    one.w.readUsage = async (account) => {
      if (mine.includes(account.id)) turns.push(account.name);
      return { refused: false, readings: 0 };
    };
    return { ...one, turns };
  }

  it("gives a stale pooled subscription with work waiting one turn, and none on the next tick", async () => {
    const n = Math.random();
    const stale = await createAccount(`Stale ${n}`, `/tokens/stale-${n}.token`);
    const fresh = await createAccount(`Fresh ${n}`, `/tokens/fresh-${n}.token`);
    const paid = await createAccount(`Paid ${n}`, `/tokens/paid-fresh-${n}.json`, { provider: "anthropic" });
    await readAgo(stale.id, 20);
    await readAgo(fresh.id, 5);
    await readAgo(paid.id, 20);
    const product = await aPooledClient(n, [stale, fresh, paid]);
    const todo = await createTodo(product.id, "work waiting", BY_HUMAN);
    await queue([todo.id]);
    const { w, turns } = counting([stale.id, fresh.id, paid.id]);
    const now = Date.now();
    await sweep(w, now);
    expect(turns).toEqual([stale.name]);
    // The turn read nothing, so the window is still stale: the throttle holds it.
    await sweep(w, now + MIN);
    expect(turns).toEqual([stale.name]);
    // Once 15 minutes have passed since the last began, it gets another,
    // and the account read 5 minutes before the first tick is stale too.
    await sweep(w, now + 16 * MIN);
    expect(turns.sort()).toEqual([fresh.name, stale.name, stale.name].sort());
    await clearOrders();
  });

  it("keys on when the window was last read, not on its newest row", async () => {
    const n = Math.random();
    const steady = await createAccount(`Steady ${n}`, `/tokens/steady-${n}.token`);
    await readAgo(steady.id, 120);
    // The same figure read a minute ago stores no row, and moves the last read.
    await readAgo(steady.id, 1);
    const product = await aPooledClient(n, [steady]);
    const todo = await createTodo(product.id, "work waiting", BY_HUMAN);
    await queue([todo.id]);
    const { w, turns } = counting([steady.id]);
    await sweep(w);
    expect(turns).toEqual([]);
    await clearOrders();
  });

  it("gives none to a pooled subscription with no work, nor to one in no pool", async () => {
    const n = Math.random();
    const idle = await createAccount(`Idle ${n}`, `/tokens/idle-${n}.token`);
    const loose = await createAccount(`Loose ${n}`, `/tokens/loose-${n}.token`);
    await readAgo(idle.id, 20);
    await readAgo(loose.id, 20);
    await aPooledClient(n, [idle]);
    // Work waits elsewhere, on a pool that holds neither.
    const busy = await aPooledClient(n + 1, [await createAccount(`Busy ${n}`, `/tokens/busy-${n}.token`)]);
    const todo = await createTodo(busy.id, "work elsewhere", BY_HUMAN);
    await queue([todo.id]);
    const { w, turns } = counting([idle.id, loose.id]);
    await sweep(w);
    expect(turns).toEqual([]);
    await clearOrders();
  });

  it("gives one to a stale pooled subscription with a session live, and stamps a refused credential", async () => {
    const n = Math.random();
    const refused = await createAccount(`Refusing ${n}`, `/tokens/refusing-${n}.token`);
    await readAgo(refused.id, 20);
    const product = await aPooledClient(n, [refused]);
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    const { w, live } = world();
    live.push({ id: role.id, status: "running" });
    let done!: () => void;
    const turned = new Promise<void>((resolve) => (done = resolve));
    w.readUsage = async (account) => {
      if (account.id === refused.id) setTimeout(done, 0);
      return { refused: account.id === refused.id, readings: 0 };
    };
    await sweep(w);
    await turned;
    await new Promise((r) => setTimeout(r, 50));
    expect((await getAccount(refused.id))?.tokenRefusedAt).toBeTruthy();
  });
});

/*
 * AFK-3995. Incident work goes first in every sweep, inside the same holds:
 * its due rests, then its queued Verifies, then new incident Dos, each oldest
 * mark first; then everything else, queued Verifies before due rests
 * (AFK-4723). And an open incident the sweep passes over carries why, and
 * since when, on the todo.
 */
describe("incident work first, and why an incident waits (AFK-3995)", () => {
  const PAST = "2000-01-01T00:00:00.000Z";
  const tick = () => new Promise((r) => setTimeout(r, 5));

  async function verifyOn(productId: string, todoId: string) {
    return await createVerification({
      productId,
      todoId,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
  }

  async function incidentsOf(n: number, { mark = true } = {}) {
    const product = await createProduct(`Waits ${Math.random()}`);
    const filed: Awaited<ReturnType<typeof createTodo>>[] = [];
    for (let i = 0; i < n; i++) filed.push(await createTodo(product.id, `w${i + 1}`, BY_HUMAN));
    if (mark) for (const t of filed) await setTodoIncident(BY_PLATFORM, t.id, "broken");
    return filed;
  }

  it("revives an incident's rest, then starts an incident's Verify, then a new incident Do, ahead of the rest", async () => {
    await setLocalCeiling(1);
    const product = await createProduct(`First ${Math.random()}`);
    const todo = (title: string) => createTodo(product.id, title, BY_HUMAN);
    // A plain rest due longest, then two incident rests, the later-due one marked first.
    const rest = await todo("plain rest");
    const restLate = await todo("incident rest, marked first");
    const restEarly = await todo("incident rest, marked second");
    for (const [t, at] of [[rest, PAST], [restEarly, "2001-01-01T00:00:00.000Z"], [restLate, "2002-01-01T00:00:00.000Z"]] as const) {
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      await setTodoRest(BY_PLATFORM, t.id, { at, why: "a soak", for: "proving" });
    }
    const parked = await todo("plain Verify");
    const parkedIncident = await todo("incident Verify");
    for (const t of [parked, parkedIncident]) await setTodoOnActivity(BY_PLATFORM, t.id, true);
    const v = await verifyOn(product.id, parked.id);
    const vi = await verifyOn(product.id, parkedIncident.id);
    const fresh = await todo("new work");
    await queue([fresh.id]);
    const freshIncident = await todo("new incident");
    await setTodoIncident(BY_PLATFORM, restLate.id, "stg is down");
    await tick();
    await setTodoIncident(BY_PLATFORM, restEarly.id, "prd is slow");
    await tick();
    await setTodoIncident(BY_PLATFORM, parkedIncident.id, "the line is stuck");
    await tick();
    await setTodoIncident(BY_PLATFORM, freshIncident.id, "the hub returns 502");

    const { w, live } = world();
    const order: string[] = [];
    const revive = w.reviveRest;
    w.reviveRest = async (id) => {
      const missed = await revive(id);
      if (!missed) order.push((await getTodo(id))!.title);
      return missed;
    };
    const startDo = w.startDo;
    w.startDo = async (id) => {
      await startDo(id);
      order.push((await getTodo(id))!.title);
    };
    w.startVerify = async (q) => {
      const row = await createSession("product", product.id, "Verify", "verify");
      await startVerification(q.id, row.id);
      live.push({ id: row.id, status: "running" });
      order.push(q.id === v.id ? "plain Verify" : q.id === vi.id ? "incident Verify" : q.id);
      return null;
    };
    // One slot: each sweep starts one thing, and its end frees the slot for the next.
    for (let i = 0; i < 7; i++) {
      await sweep(w);
      for (const s of live) s.status = "ended";
    }
    expect(order).toEqual([
      "incident rest, marked first",
      "incident rest, marked second",
      "incident Verify",
      "new incident",
      "plain Verify",
      "plain rest",
      "new work",
    ]);
  });

  it("starts nothing past a full cell, the kill switch or adoption, and says so on the incident", async () => {
    await setLocalCeiling(1);
    const product = await createProduct(`Held ${Math.random()}`);
    const busy = await createTodo(product.id, "busy", BY_HUMAN);
    const incident = await createTodo(product.id, "incident", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, incident.id, "prd is down");
    const { w, hand, started, end } = world();
    const holder = await hand(busy.id);
    const info = vi.spyOn(log, "info");
    try {
      await sweep(w);
      expect(started).toEqual([]);
      const full = (await incidentWaitOf(incident.id))!;
      expect(full).toMatchObject({ kind: "slots", line: `all 1 of ${(await localCell())!.name}'s Do slots are in use` });
      const logged = () => info.mock.calls.filter(([m, line]) => m === "ready-sweep" && String(line).includes(incident.ref));
      expect(logged()).toHaveLength(1);
      expect(String(logged()[0][1])).toContain("Do slots are in use");
      // The same reason next tick writes nothing, and keeps when it began.
      await sweep(w);
      expect(await incidentWaitOf(incident.id)).toEqual(full);
      expect(logged()).toHaveLength(1);

      end(holder);
      await recordKillSwitch({ act: "engage", person: null, why: "a drill" });
      await sweep(w);
      expect(started).toEqual([]);
      expect(await incidentWaitOf(incident.id)).toMatchObject({ kind: "kill-switch", line: "the kill switch is engaged" });
      await recordKillSwitch({ act: "release", person: null, why: "over" });

      w.adoptionSettled = () => false;
      await sweep(w);
      expect(started).toEqual([]);
      expect(await incidentWaitOf(incident.id)).toMatchObject({ kind: "adoption" });

      // Started, it is on Activity, and the stamp goes.
      w.adoptionSettled = () => true;
      await sweep(w);
      expect(started).toEqual([incident.ref]);
      expect(await incidentWaitOf(incident.id)).toBeNull();
      // Off Activity and marked again, it carries nothing from before.
      await setTodoOnActivity(BY_PLATFORM, incident.id, false);
      await setTodoIncident(BY_PLATFORM, incident.id, "prd is down again");
      expect(await incidentWaitOf(incident.id)).toBeNull();
    } finally {
      info.mockRestore();
    }
  });

  it("names a hub cell's hold without its count, so a moving count writes nothing", async () => {
    const [incident] = await incidentsOf(1);
    const { w, started } = world();
    let ahead = 2;
    w.roomForDo = async () => false;
    w.dosAhead = async () => ahead;
    await sweep(w);
    expect(started).toEqual([]);
    const first = (await incidentWaitOf(incident.id))!;
    expect(first).toMatchObject({ kind: "cell" });
    expect(first.line).not.toMatch(/ahead/);
    ahead = 5;
    await sweep(w);
    expect(await incidentWaitOf(incident.id)).toEqual(first);
    expect(holdWait({ kind: "cell", cell: "X", ahead: 2 })).toEqual(holdWait({ kind: "cell", cell: "X", ahead: 9 }));
  });

  it("keeps when a reason began while its words move, and starts again when the reason changes", async () => {
    const [incident] = await incidentsOf(1);
    expect(await stampIncidentWait(incident.id, { kind: "backoff", line: "didn't start · boom; next try at 10:01 UTC" })).toBe(true);
    const first = (await incidentWaitOf(incident.id))!;
    await tick();
    expect(await stampIncidentWait(incident.id, { kind: "backoff", line: "didn't start · boom; next try at 10:03 UTC" })).toBe(true);
    expect(await incidentWaitOf(incident.id)).toMatchObject({ line: "didn't start · boom; next try at 10:03 UTC", since: first.since });
    expect(await stampIncidentWait(incident.id, { kind: "backoff", line: "didn't start · boom; next try at 10:03 UTC" })).toBe(false);
    await tick();
    await stampIncidentWait(incident.id, { kind: "slots", line: "all 1 of M5's Do slots are in use" });
    expect((await incidentWaitOf(incident.id))!.since > first.since).toBe(true);
  });

  it("gives an incident outside the order its standing's words, and one backing off its failure and next try", async () => {
    const [need, stopped, iced, scheduled, needing, backingOff] = await incidentsOf(6, { mark: false });
    await setTodoOnActivity(BY_PLATFORM, stopped.id, true);
    await setTodoOnActivity(BY_PLATFORM, stopped.id, false, { id: "p-1", name: "Sam Rivers" });
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await setTodoSurfacesOn(BY_PLATFORM, scheduled.id, "2999-01-01");
    await addTodoNeed(BY_PLATFORM, needing.id, need.id);
    await recordStartFailure(backingOff.id, "didn't start · the account's token can't be read");
    const other = await createProduct(`Ceiling ${Math.random()}`);
    const capped = await createTodo(other.id, "capped", BY_HUMAN);
    await setSpendCeiling(other.id, 1);
    await recordSpend({ source: "eval", productId: other.id, costUsd: 5, label: "eval" });
    for (const t of [stopped, iced, scheduled, needing, backingOff, capped]) await setTodoIncident(BY_PLATFORM, t.id, "broken");
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    const line = async (id: string) => (await incidentWaitOf(id))?.line;
    expect(await line(stopped.id)).toBe("stopped by Sam");
    expect(await line(iced.id)).toBe("it is iced, and starts once a person thaws it");
    expect(await line(scheduled.id)).toBe("it is scheduled for 2999-01-01");
    expect(await line(needing.id)).toBe(`it needs ${need.ref} done first`);
    const backoff = (await line(backingOff.id))!;
    expect(backoff).toMatch(/^didn't start · the account's token can't be read; next try at \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    expect(await line(capped.id)).toBe(`${other.name}'s spend ceiling is holding new work`);
  });

  // A need on another client's product reaches the line by its own read where that product is outside the orders (AFK-14654).
  it.each([
    ["active", false],
    ["archived", true],
  ])("names every unmet need in an incident's needs line, one on another client's %s product too", async (_, archived) => {
    const [need, needing] = await incidentsOf(2, { mark: false });
    const elsewhere = await createClient(`Elsewhere ${Math.random()}`);
    const theirProduct = await createProduct(`Elsewhere work ${Math.random()}`, { clientId: elsewhere.id });
    const theirs = await createTodo(theirProduct.id, "theirs", BY_HUMAN);
    if (archived) await setProductStatus(theirProduct.id, "archived");
    await addTodoNeed(BY_PLATFORM, needing.id, need.id);
    await addTodoNeed(BY_PLATFORM, needing.id, theirs.id);
    await setTodoIncident(BY_PLATFORM, needing.id, "broken");
    const { w, started } = world();

    await sweep(w);
    expect(started).toEqual([]);
    expect(await incidentWaitOf(needing.id)).toMatchObject({ kind: "needs", line: `it needs ${need.ref}, ${theirs.ref} done first` });
  });

  it("clears the line once the incident loses its mark or closes", async () => {
    await setLocalCeiling(0);
    const [unmarked, closed] = await incidentsOf(2);
    const { w } = world();
    await sweep(w);
    expect(await incidentWaitOf(unmarked.id)).toMatchObject({ kind: "slots" });
    expect(await incidentWaitOf(closed.id)).toMatchObject({ kind: "slots" });
    await setTodoIncident(BY_PLATFORM, unmarked.id, null);
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await sweep(w);
    // Marked again before any sweep, neither carries the old line.
    await setTodoIncident(BY_PLATFORM, unmarked.id, "broken again");
    await setTodoState(BY_PLATFORM, closed.id, "open");
    await setTodoIncident(BY_PLATFORM, closed.id, "broken again");
    expect(await incidentWaitOf(unmarked.id)).toBeNull();
    expect(await incidentWaitOf(closed.id)).toBeNull();
  });
});
