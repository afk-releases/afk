import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { clearStartFailure, createProduct, getTodo, listDueRests, recordStartFailure, setTodoIncident, setTodoOnActivity, setTodoRest, updateProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, queuedVerifications, startVerification } from "@/lib/store/bound/verifications";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { admit, cellQueue, type Placement, placementOf, promiseDoRoom, releaseDoRoom, released, reportSessions, roomForDo, roomsAtTick, sizeFor } from "./cells/sessions";
import { clearOrders, queue } from "./order-testing";
import { sweep, type SweepWorld } from "./ready-sweep";

/**
 * Queued Verifies take the room in their cell ahead of due revives and new
 * Dos (AFK-4723): first in the tick's order, past a queue full of Dos, and
 * with their room promised, as a Do's is (AFK-4059), until their own admit
 * takes it over.
 */
const GiB = 1024 ** 3;
const DO = sizeFor("do", null);
const PAST = "2000-01-01T00:00:00.000Z";

/** One burst node, its pool at its most nodes, no reserve, with `waiting` Dos' pods waiting for room: one fills its queue. */
function cell(waiting: string[] = []) {
  reportSessions(LOCAL_CELL_ID, {
    budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: 2 * DO.memoryBytes + GiB, mostNodes: 1, nodes: ["n1"] } } },
    server: "",
    sandboxes: waiting.map((session) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const })),
  });
}

async function productInCell() {
  const client = await createClient(`Verify room ${Math.random()}`);
  await updateClient(client.id, { cellId: LOCAL_CELL_ID });
  const product = await createProduct(`Verify room ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return product;
}

async function parkedOnVerify(productId: string, title: string) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const v = await createVerification({
    productId,
    todoId: todo.id,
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
  return { todo, v };
}

async function dueRest(productId: string, title: string) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await setTodoRest(BY_PLATFORM, todo.id, { at: PAST, why: "a soak", for: "proving" });
  return todo;
}

/**
 * The sweep's world on a hub: room asked of the cell and promised there. A
 * Verify started here is a session at once, handed over by its own
 * placement; a Do's start or revive only records what it was.
 */
function world(productId: string) {
  const live: { id: string; status: SessionStatus }[] = [];
  const order: string[] = [];
  const verifySessions: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    roomForDo,
    roomsAtTick: async () => roomsAtTick(),
    promiseRoom: async (todo, job) => await promiseDoRoom(todo.productId, todo.id, job),
    releaseRoom: async (todo, job) => releaseDoRoom(todo.id, job),
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      order.push((await getTodo(todoId))!.title);
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      order.push((await getTodo(todoId))!.title);
      return null;
    },
    startVerify: async (v) => {
      if (v.productId !== productId) return "another case's";
      const row = await createSession("product", productId, "Verify", "verify");
      await startVerification(v.id, row.id);
      live.push({ id: row.id, status: "running" });
      verifySessions.push(row.id);
      order.push(`Verify of ${(await getTodo(v.todoId))!.title}`);
      return null;
    },
  };
  return { w, order, verifySessions };
}

const admitted: string[] = [];

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  // Rounds other cases left queued would take this case's room first.
  for (const v of await queuedVerifications()) await startVerification(v.id, `elsewhere-${v.id}`);
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(() => {
  for (const s of admitted.splice(0)) released(s);
  for (const t of promised.splice(0)) {
    releaseDoRoom(t, "do");
    releaseDoRoom(t, "verify");
  }
});

const promised: string[] = [];

describe("a queued Verify takes its cell's room ahead of due revives (AFK-4723)", () => {
  it("starts the Verify, not either due revive, where the cell's queue is full", async () => {
    cell(["s-waiting"]);
    const product = await productInCell();
    const first = await dueRest(product.id, "due first");
    const second = await dueRest(product.id, "due second");
    const { todo: parked } = await parkedOnVerify(product.id, "parked");
    promised.push(first.id, second.id, parked.id);
    const { w, order } = world(product.id);

    await sweep(w);
    expect(order).toEqual(["Verify of parked"]);
  });

  it("has the Verify's own admit take its promise over, leaving its parked Do's apart", async () => {
    cell();
    const product = await productInCell();
    const { todo: parked } = await parkedOnVerify(product.id, "parked");
    promised.push(parked.id);
    const { w, order, verifySessions } = world(product.id);

    await sweep(w);
    expect(order).toEqual(["Verify of parked"]);
    // A message revives the parked Do meanwhile, and its room is promised too: the cell's queue is full.
    await promiseDoRoom(product.id, parked.id);
    expect(await roomForDo(product.id)).toBe(false);
    expect(cellQueue(LOCAL_CELL_ID)!.waiting).toBe(2);

    const placement = await placementOf(verifySessions[0]);
    expect(placement.todoId).toBe(parked.id);
    expect(await admit(placement, undefined, 60_000)).toBe("cold");
    admitted.push(verifySessions[0]);
    // The Verify's session holds its own place now, and the Do's promise still holds the other.
    expect(cellQueue(LOCAL_CELL_ID)!.waiting).toBe(2);
    expect(await roomForDo(product.id)).toBe(false);
    // The Verify ended, its promise isn't left behind: the Do's alone holds a place.
    released(verifySessions[0]);
    admitted.splice(0);
    expect(cellQueue(LOCAL_CELL_ID)!.waiting).toBe(1);
  });
});

describe("incident work keeps its place ahead of every other Verify (AFK-4723, AFK-3995)", () => {
  it("revives an incident's rest, starts an incident's Do again and its Verify, each ahead of an older plain Verify", async () => {
    const product = await productInCell();
    const { todo: plain } = await parkedOnVerify(product.id, "plain");
    const rest = await dueRest(product.id, "incident rest");
    const retry = await createTodo(product.id, "incident retry", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, retry.id, true);
    await recordStartFailure(retry.id, "didn't start · its runner died");
    const { todo: incidentParked } = await parkedOnVerify(product.id, "incident parked");
    for (const t of [rest, retry, incidentParked]) await setTodoIncident(BY_PLATFORM, t.id, "the line is stuck");
    promised.push(plain.id, rest.id, retry.id, incidentParked.id);
    const { w, order, verifySessions } = world(product.id);
    w.startFailed = async () => [(await getTodo(retry.id))!].filter((t) => t.startFailedAt !== null);
    w.freshStartNeverUp = async () => true;
    w.retryStart = async (todoId) => {
      await clearStartFailure(todoId);
      order.push((await getTodo(todoId))!.title);
    };
    // Past the retry's backoff. Room for one each tick, and each tick's start ends before the next.
    const later = Date.now() + 24 * 3600_000;
    for (let i = 0; i < 4; i++) {
      cell();
      await sweep(w, later);
      for (const t of [rest.id, retry.id, incidentParked.id, plain.id]) {
        releaseDoRoom(t);
        releaseDoRoom(t, "verify");
      }
      for (const s of verifySessions) released(s);
    }
    expect(order).toEqual(["incident rest", "incident retry", "Verify of incident parked", "Verify of plain"]);
  });
});

/** A Do of this todo waiting in afk's queue for room in the cell. */
function queuedDo(sessionId: string, todoId: string, productId: string) {
  const p: Placement = {
    sessionId,
    cellId: LOCAL_CELL_ID,
    cellName: "Dev Squad's cell",
    clientId: "c",
    clientSlug: "c",
    productId,
    productSlug: null,
    job: "do",
    size: DO,
    warm: null,
    todoId,
  };
  let got: "warm" | "cold" | Error | "waiting" = "waiting";
  const admitted = admit(p, undefined, 60_000).catch((e: Error) => e);
  void admitted.then((r) => (got = r));
  return { admitted, got: () => got };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("a queued Verify isn't held behind a Do waiting in afk's queue (AFK-4749)", () => {
  it("starts the Verify while a Do waits in afk, and no new Do", async () => {
    // The cell's queue is full: a Do comes and waits in afk.
    cell(["s-a"]);
    const product = await productInCell();
    const held = await createTodo(product.id, "held Do", BY_HUMAN);
    const waiting = queuedDo("s-held", held.id, product.id);
    await settle();
    expect(waiting.got()).toBe("waiting");
    const { todo: parked } = await parkedOnVerify(product.id, "parked");
    const fresh = await createTodo(product.id, "new work", BY_HUMAN);
    await queue([fresh.id]);
    promised.push(parked.id, fresh.id);
    const { w, order } = world(product.id);

    await sweep(w);
    expect(order).toEqual(["Verify of parked"]);
    // A new Do still waits behind the one in afk's queue (AFK-4059).
    expect(waiting.got()).toBe("waiting");
    releaseDoRoom(parked.id, "verify");
    expect(await roomForDo(product.id)).toBe(false);
    expect(await roomForDo(product.id, "verify")).toBe(true);
    // The waiting pod gets its node, and the Do waiting in afk goes in.
    cell();
    expect(await waiting.admitted).toBe("cold");
    admitted.push("s-held");
  });
});
