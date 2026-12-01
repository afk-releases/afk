import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct, getTodo, listDueRests, markAnswersDue, setTodoOnActivity, setTodoRest, setTodoWait, updateProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { admit, type Placement, promiseDoRoom, releaseDoRoom, released, reportSessions, roomForDo, sizeFor } from "./cells/sessions";
import { clearOrders, queue } from "./order-testing";
import { sweep, type SweepWorld } from "./ready-sweep";

/**
 * A parked Do whose card is answered is revived ahead of new work in its
 * cell (AFK-4059), on a cell whose queue holds one Do waiting for room. A
 * start reaches its cell's hand-over only once its session is set up, after
 * the sweep has moved on, so these drive the real hand-over the way a start
 * does: later, unawaited.
 */
const GiB = 1024 ** 3;
const DO = sizeFor("do", null);

/** One burst node, its pool at its most nodes, no reserve, with `waiting` Dos' pods waiting for room: one fills its queue. */
function cellWithRoomForOne(waiting: string[] = []) {
  reportSessions(LOCAL_CELL_ID, {
    budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: DO.memoryBytes + GiB, mostNodes: 1, nodes: ["n1"] } } },
    server: "",
    sandboxes: waiting.map((session) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const })),
  });
}

async function inCell(title: string) {
  const client = await createClient(`Revive ${Math.random()}`);
  await updateClient(client.id, { cellId: LOCAL_CELL_ID });
  const product = await createProduct(`Revive ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return { product, todo: await createTodo(product.id, title, BY_HUMAN) };
}

/** A Do parked on a stored card on this todo, its card now answered: due, as `markAnswersDue` leaves it. */
async function answeredPark(todoId: string) {
  await setTodoOnActivity(BY_PLATFORM, todoId, true);
  await setTodoWait(BY_PLATFORM, todoId, { on: { kind: "card" }, why: "Laurence's answer on the card" });
  await markAnswersDue(todoId);
}

function placement(sessionId: string, todoId: string, productId: string): Placement {
  return { sessionId, cellId: LOCAL_CELL_ID, cellName: "Dev Squad's cell", clientId: "c", clientSlug: "c", productId, productSlug: null, job: "do", size: DO, warm: null, todoId };
}

/** The sweep's world, each start reaching the cell's hand-over a moment later, as a real one does. */
function world() {
  const live: { id: string; status: SessionStatus }[] = [];
  const admits = new Map<string, Promise<"warm" | "cold" | Error>>();
  const toCell = async (todoId: string) => {
    const t = (await getTodo(todoId))!;
    const p = placement(`s-${t.ref}`, t.id, t.productId);
    admits.set(t.ref, new Promise((resolve) => setTimeout(resolve, 5)).then(() => admit(p, undefined, 60_000).catch((e: Error) => e)));
  };
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    roomForDo,
    promiseRoom: async (todo) => await promiseDoRoom(todo.productId, todo.id),
    releaseRoom: async (todo) => releaseDoRoom(todo.id),
    startDo: async (todoId) => {
      await setTodoOnActivity(BY_PLATFORM, todoId, true);
      await toCell(todoId);
    },
    reviveRest: async (todoId) => {
      await setTodoRest(BY_PLATFORM, todoId, null);
      await toCell(todoId);
      return null;
    },
  };
  return { w, admits };
}

const admitted: string[] = [];

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(4);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(() => {
  for (const s of admitted.splice(0)) released(s);
});

describe("an answered Do's revive keeps its room ahead of new work (AFK-4059)", () => {
  it("revives the answered Do and starts no new Do into the one room in the same sweep", async () => {
    cellWithRoomForOne();
    const { todo: parked } = await inCell("parked on a card");
    await answeredPark(parked.id);
    const { todo: fresh } = await inCell("new work");
    await queue([fresh.id]);
    const { w, admits } = world();

    expect(await sweep(w)).toEqual([parked.id]);
    expect([...admits.keys()]).toEqual([parked.ref]);
    expect(await admits.get(parked.ref)).toBe("cold");
    admitted.push(`s-${parked.ref}`);
  });

  it("admits a revived Do waiting for room ahead of a new Do that comes as the room frees", async () => {
    // A revived Do came to a full cell, and waits in afk for room.
    cellWithRoomForOne(["s-waiting"]);
    const { todo: parked, product: parkedOn } = await inCell("parked on a card");
    const waiting = admit(placement(`s-${parked.ref}`, parked.id, parkedOn.id), undefined, 60_000);
    let revive: "warm" | "cold" | Error | "waiting" = "waiting";
    void waiting.then((r) => (revive = r));
    await new Promise((r) => setTimeout(r, 20));
    expect(revive).toBe("waiting");

    // The waiting pod gets its node, and a new Do reaches the cell in the same moment.
    const { todo: fresh, product } = await inCell("new work");
    cellWithRoomForOne();
    const late = admit(placement("s-late", fresh.id, product.id), undefined, 60_000).then(() => "admitted" as const, (e: Error) => e);
    expect(await waiting).toBe("cold");
    admitted.push(`s-${parked.ref}`);
    let lateGot: string | Error = "waiting";
    void late.then((r) => (lateGot = r));
    await new Promise((r) => setTimeout(r, 20));
    expect(lateGot).toBe("waiting");
    // Room again, and the new Do goes in its turn.
    released(`s-${parked.ref}`);
    expect(await late).toBe("admitted");
    admitted.push("s-late");
  });
});
