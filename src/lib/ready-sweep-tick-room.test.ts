import { BY_PLATFORM } from "./domain/todos";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A product whose Do is small enough to fit where a default Do doesn't, read when cells/sessions.ts loads.
vi.hoisted(() => {
  const small = { cpuRequestMillis: 250, cpuLimitMillis: 1000, memoryBytes: 512 * 1024 ** 2 };
  process.env.AFK_PRODUCT_SESSION_SIZES = JSON.stringify({ "tick-small": { do: small } });
});
import { addCell } from "@/lib/store/bound/cells";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { setTodoNeeds } from "@/lib/store/bound/needs";
import { createProduct, getTodo, listDueRests, markWaitMet, setTodoIncident, setTodoOnActivity, setTodoRest, setTodoWait, updateProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { queuedVerifications, startVerification } from "@/lib/store/bound/verifications";
import { BY_HUMAN, type Todo } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { admit, dosAheadOf, landingLanded, landingWaitsFrom, pacedIn, promiseDoRoom, releaseDoRoom, released, reportSessions, roomForDo, roomsAtTick, sizeFor, type Placement } from "./cells/sessions";
import { clearOrders, queue } from "./order-testing";
import { queueStatus, sweep, type SweepWorld } from "./ready-sweep";

/**
 * The ready sweep takes each cell's room once a tick and spends it down the
 * order (AFK-4939): room that frees during the tick goes to nobody until the
 * next, where the highest todo held for it takes it; and the first todo a
 * cell refuses room closes it for the tick, while other cells carry on.
 */
const GiB = 1024 ** 3;
const DO = sizeFor("do", null);

/** A cell placing by Kubernetes (AFK-2627) with a queue `depth` deep, `waiting` Dos in it with no node yet. */
function kubeCell(cellId: string, depth: number, waiting: string[]) {
  reportSessions(cellId, {
    budget: { memoryBytes: 0, reserveBytes: 0 },
    server: "",
    queueDepth: depth,
    sandboxes: waiting.map((session) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const })),
  });
}

async function newCell(name: string): Promise<string> {
  return (await addCell(`tick-${Math.random().toString(36).slice(2)}`, `${name} ${Math.random().toString(36).slice(2, 8)}`)).id;
}

async function productIn(cellId: string) {
  const client = await createClient(`Tick room ${Math.random()}`);
  await updateClient(client.id, { cellId });
  const product = await createProduct(`Tick room ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return product;
}

const promised: string[] = [];

async function queued(productId: string, ...titles: string[]): Promise<Todo[]> {
  const todos: Todo[] = [];
  for (const title of titles) todos.push(await createTodo(productId, title, BY_HUMAN));
  await queue(todos.map((t) => t.id));
  promised.push(...todos.map((t) => t.id));
  return todos;
}

/** The sweep's world on a hub: each tick's room taken by `roomsAtTick`, and a Do's start only recorded. */
function world() {
  const order: string[] = [];
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => [],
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
  };
  return { w, order };
}

/** Room asked of one product frees `free()` just before the room question of its `n`th todo this tick. */
function freesBefore(w: SweepWorld, productId: string, n: number, free: () => void) {
  let asked = 0;
  w.neverHoldsDo = async (p) => {
    if (p === productId && ++asked === n) free();
    return null;
  };
}

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  for (const v of await queuedVerifications()) await startVerification(v.id, `elsewhere-${v.id}`);
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
});

// cells/sessions.ts has read it; the next file this worker runs starts without it.
afterAll(() => {
  delete process.env.AFK_PRODUCT_SESSION_SIZES;
});

afterEach(() => {
  for (const t of promised.splice(0)) {
    releaseDoRoom(t, "do");
    releaseDoRoom(t, "verify");
  }
});

describe("room that frees during a tick is the next tick's (AFK-4939)", () => {
  it("starts nothing later in the tick, and gives it to the highest todo held for room on the next", async () => {
    const id = await newCell("freed");
    kubeCell(id, 1, ["s-waiting"]);
    const product = await productIn(id);
    await queued(product.id, "held first", "later");
    const { w, order } = world();
    // The waiting Do gets its node after the first was refused room, before the walk reaches the second.
    freesBefore(w, product.id, 2, () => kubeCell(id, 1, []));

    await sweep(w);
    expect(order).toEqual([]);

    w.neverHoldsDo = async () => null;
    await sweep(w);
    expect(order).toEqual(["held first"]);
  });

  it("gives a Do coming back the room ahead of new work on the next tick", async () => {
    const id = await newCell("back");
    kubeCell(id, 1, ["s-waiting"]);
    const product = await productIn(id);
    await queued(product.id, "new work");
    const back = await createTodo(product.id, "coming back", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, back.id, true);
    await setTodoRest(BY_PLATFORM, back.id, { at: "2000-01-01T00:00:00.000Z", why: "a soak", for: "proving" });
    promised.push(back.id);
    const { w, order } = world();
    // Room frees after the rest was refused it, before the walk reaches new work.
    freesBefore(w, product.id, 2, () => kubeCell(id, 1, []));

    await sweep(w);
    expect(order).toEqual([]);

    w.neverHoldsDo = async () => null;
    await sweep(w);
    expect(order).toEqual(["coming back"]);
  });
});

describe("a cell refusing one todo room starts nothing more that tick (AFK-4939)", () => {
  it("stops the full cell at its first refusal while the other cell carries on", async () => {
    const full = await newCell("full");
    const other = await newCell("other");
    kubeCell(full, 1, []);
    kubeCell(other, 2, []);
    const inFull = await productIn(full);
    const inOther = await productIn(other);
    await queued(inFull.id, "full 1", "full 2", "full 3");
    await queued(inOther.id, "other 1", "other 2");
    const { w, order } = world();
    // Room in the full cell frees once its second todo was refused it: its third still waits.
    freesBefore(w, inFull.id, 3, () => kubeCell(full, 2, []));

    await sweep(w);
    expect(order).toContain("full 1");
    expect(order).toContain("other 1");
    expect(order).toContain("other 2");
    expect(order).not.toContain("full 2");
    expect(order).not.toContain("full 3");
  });

  it("starts no smaller Do lower in the order once the cell refused the todo above it room", async () => {
    const full = await newCell("top");
    const other = await newCell("carries on");
    // One Do runs, and the reserve kept beside it leaves 1 GiB more for Dos (AFK-10246): a small Do fits it, a default one doesn't.
    reportSessions(full, {
      budget: { memoryBytes: DO.memoryBytes + 3 * GiB, reserveBytes: 2 * GiB },
      server: "",
      sandboxes: [{ session: `s-${full}`, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: "n1" }],
    });
    kubeCell(other, 1, []);
    const client = await createClient(`Tick room ${Math.random()}`);
    await updateClient(client.id, { cellId: full });
    const big = await createProduct(`Tick room ${Math.random()}`, { clientId: client.id });
    const small = await createProduct("Tick small", { clientId: client.id });
    expect(small.slug).toBe("tick-small");
    const inOther = await productIn(other);
    await queued(big.id, "big");
    await queued(small.id, "small");
    await queued(inOther.id, "other 1");
    const { w, order } = world();
    const asked: string[] = [];
    w.neverHoldsDo = async (p) => {
      asked.push(p === big.id ? "big" : p === small.id ? "small" : "other");
      return null;
    };

    await sweep(w);
    // The small Do was reached after the big one was refused, and fit the room left, yet nothing more started in that cell.
    expect(asked.indexOf("big")).toBeLessThan(asked.indexOf("small"));
    expect(await roomForDo(small.id)).toBe(true);
    expect(order).toEqual(["other 1"]);
  });

  it("lets a todo held by its own hold pass without stopping its cell", async () => {
    const id = await newCell("own");
    kubeCell(id, 1, []);
    const product = await productIn(id);
    const neverProduct = await productIn(id);
    const blocker = await createTodo(product.id, "unfinished need", BY_HUMAN);
    const [waits] = await queued(product.id, "waits on a need", "ready");
    await setTodoNeeds(BY_PLATFORM, waits.id, [blocker.id]);
    await queued(neverProduct.id, "never fits");
    const { w, order } = world();
    // Held by holds of its own, a need and a node too small, met before any room question.
    w.neverHoldsDo = async (p) => (p === neverProduct.id ? "a node of its cell can never hold it" : null);

    await sweep(w);
    expect(order).toEqual(["ready"]);
  });
});

describe("under Kubernetes placement, a cell's free queue places are counted once a tick (AFK-4939)", () => {
  it("spends the places free at the tick's start, and leaves a place that frees to the next tick", async () => {
    const id = await newCell("kube");
    // A queue two deep with one Do waiting: one place free.
    kubeCell(id, 2, ["s-waiting"]);
    const product = await productIn(id);
    await queued(product.id, "takes the place", "held", "later");
    const { w, order } = world();
    // The waiting Do gets its node just before the second asks for a place.
    freesBefore(w, product.id, 2, () => kubeCell(id, 2, []));

    await sweep(w);
    expect(order).toEqual(["takes the place"]);

    w.neverHoldsDo = async () => null;
    await sweep(w);
    expect(order).toEqual(["takes the place", "held"]);
  });
});

describe("under Kubernetes placement, a cell's queue holds one node's worth of waiting Dos where its pool can grow (AFK-8991)", () => {
  /** A cell whose Dos' pool gives a Do 2.5 Dos' room a node and has `nodes` of its 3, one Do waiting: for a node the pool is making, or for room where `waiting` says so. */
  function growing(cellId: string, nodes: number, waiting: "node" | "room" = "node") {
    reportSessions(cellId, {
      budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: 2.5 * DO.memoryBytes, mostNodes: 3, nodes: Array.from({ length: nodes }, (_, i) => `n${i + 1}`) } } },
      server: "",
      sandboxes: [{ session: `s-${cellId}`, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting }],
    });
  }

  it("starts new Dos until those waiting ask a node's room, and holds the next in afk", async () => {
    const id = await newCell("node");
    growing(id, 1);
    const product = await productIn(id);
    await queued(product.id, "second", "third", "held");
    const { w, order } = world();

    await sweep(w);
    // One waits and two more are promised: three Dos' room is past the node's 2.5, so the fourth waits in afk.
    expect(order).toEqual(["second", "third"]);
  });

  it("holds a second Do while the waiting one's pod says no node is coming for it, though its pool could grow", async () => {
    const id = await newCell("unmade");
    growing(id, 1, "room");
    const product = await productIn(id);
    await queued(product.id, "held");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual([]);
  });

  it("holds a second Do where no node size is known: no pools, no live node, no budget", async () => {
    const id = await newCell("unsized");
    reportSessions(id, {
      budget: { memoryBytes: 0, reserveBytes: 0 },
      server: "",
      sandboxes: [{ session: `s-${id}`, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "node" as const }],
    });
    const product = await productIn(id);
    await queued(product.id, "held");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual([]);
  });

  it("holds a second Do once its pool is at its most nodes, since no node more is coming for it", async () => {
    const id = await newCell("full");
    growing(id, 3);
    const product = await productIn(id);
    await queued(product.id, "held");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual([]);
  });

  it("counts the Dos waiting for the first node of a pool at no node, though the cell reads their pods nowhere (AFK-13020)", async () => {
    // After a quiet night the Dos' pool has scaled to none, so the scheduler turns every node away for another
    // pool's taint, and the cell reads two new Dos' pods as ones no node there could take.
    const id = await newCell("none");
    const nowhere = (session: string) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, pool: "burst" as const, node: null, waiting: "room" as const, nowhere: true as const });
    reportSessions(id, {
      budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: 2.5 * DO.memoryBytes, mostNodes: 3, nodes: [] } } },
      server: "",
      placement: "kubernetes",
      sandboxes: [nowhere(`a-${id}`), nowhere(`b-${id}`)],
    });
    const product = await productIn(id);
    await queued(product.id, "first", "held", "also held");
    const { w, order } = world();

    await sweep(w);
    // Two wait for the node the pool makes: a third Do's room is past its 2.5, so one start is promised, not a node's worth.
    expect(order).toEqual(["first"]);
  });
});

describe("behind landings waiting for room, a tick promises a new Do only as many as the cell owes (AFK-8991)", () => {
  const lander = new Map<string, string>();
  beforeEach(() => landingWaitsFrom(() => lander));
  afterEach(() => {
    lander.clear();
    landingWaitsFrom(() => new Map());
  });

  it("starts one new Do when two landings landed with no Do ready, and holds the second for the next landing", async () => {
    const id = await newCell("paced");
    kubeCell(id, 9, []);
    for (const l of ["L1", "L2", "L3"]) lander.set(l, id);
    // L1 and L2 land while no Do is ready: one start is owed, not two.
    for (const l of ["L1", "L2"]) {
      lander.delete(l);
      landingLanded(id, new Set(lander.keys()));
    }
    expect(pacedIn(id)).toBe(1);
    const product = await productIn(id);
    await queued(product.id, "first", "second");
    const { w, order } = world();

    await sweep(w);
    // The promise to the first spends what the cell owes, so the second isn't started to wait at its hand-over.
    expect(order).toEqual(["first"]);
  });
});

describe("under Kubernetes placement, a cell finishes the work in it before it starts new Dos (AFK-4037)", () => {
  /** A cell placing by Kubernetes with its queue empty, a Verify's pod waiting for room or for a node. */
  function verifyWaits(cellId: string, waiting: "room" | "node" | null) {
    reportSessions(cellId, {
      budget: { memoryBytes: 0, reserveBytes: 0 },
      server: "",
      queueDepth: 2,
      sandboxes: waiting ? [{ session: `v-${cellId}`, job: "verify", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting }] : [],
    });
  }

  it("starts no new Do, whoever's, while a Verify in the cell waits for room, and starts the top one once it is placed", async () => {
    const id = await newCell("finish");
    verifyWaits(id, "room");
    const mine = await productIn(id);
    const theirs = await productIn(id);
    await queued(mine.id, "mine");
    await queued(theirs.id, "theirs");
    const { w, order } = world();
    w.dosAhead = dosAheadOf;

    await sweep(w);
    expect(order).toEqual([]);
    expect(await dosAheadOf(mine.id, "new")).toBe(1);

    verifyWaits(id, null);
    await sweep(w);
    expect(order).toEqual(["mine", "theirs"]);
  });

  it("tells Overview the cell holds the product's next new Do for room, with how many wait ahead", async () => {
    const id = await newCell("tile");
    verifyWaits(id, "room");
    const product = await productIn(id);
    await queued(product.id, "held");
    const { w } = world();
    w.dosAhead = dosAheadOf;
    const held = (await queueStatus(w)).products.find((p) => p.productId === product.id)!;
    // Off a hub its cell reads as the local one; the count is the Kubernetes-placed cell's.
    expect(held.roomHold).toMatchObject({ ahead: 1 });

    verifyWaits(id, null);
    expect((await queueStatus(w)).products.find((p) => p.productId === product.id)!.roomHold).toBeNull();
  });

  it("doesn't hold a new Do behind a Verify waiting only for a node its pool is making", async () => {
    const id = await newCell("grows");
    verifyWaits(id, "node");
    const product = await productIn(id);
    await queued(product.id, "new work");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual(["new work"]);
  });

  it("starts an incident's new Do, and revives a Do coming back, while a Verify waits for room", async () => {
    const id = await newCell("incident");
    verifyWaits(id, "room");
    const product = await productIn(id);
    const [fire] = await queued(product.id, "fire", "new work");
    await setTodoIncident(BY_PLATFORM, fire.id, "the line is stuck");
    const back = await createTodo(product.id, "coming back", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, back.id, true);
    await setTodoRest(BY_PLATFORM, back.id, { at: "2000-01-01T00:00:00.000Z", why: "a soak", for: "proving" });
    promised.push(back.id);
    const { w, order } = world();

    await sweep(w);
    expect(order.sort()).toEqual(["coming back", "fire"]);
  });
});


describe("under Kubernetes placement, a Do back for its change Verify's verdict takes the room its round frees (AFK-6072)", () => {
  /** A Do parked on its Verify's round, whose verdict met the wait. */
  async function verdictOn(productId: string, title: string, outcome: "passed" | "sent_back" | "lapsed") {
    const todo = await createTodo(productId, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "verify", verificationId: `v-${todo.id}`, repo: "afk", branch: "s/x/y", round: 1, outcome }, why: "its Verify" });
    await markWaitMet(todo.id);
    promised.push(todo.id);
    return todo;
  }
  const doOf = (todo: Todo, cellId: string): Placement => ({
    sessionId: `do-${todo.id}`,
    cellId,
    cellName: "Kube cell",
    clientId: "client",
    clientSlug: "client",
    productId: todo.productId,
    productSlug: null,
    job: "do",
    size: DO,
    warm: null,
    todoId: todo.id,
  });

  it("revives it past a full queue, and hands it to the scheduler at once, ahead of a Do coming back for anything else", async () => {
    const id = await newCell("verdict");
    // The queue is full: two Dos' pods wait for room.
    kubeCell(id, 2, ["s-a", "s-b"]);
    const product = await productIn(id);
    const passed = await verdictOn(product.id, "passed", "passed");
    const sentBack = await verdictOn(product.id, "sent back", "sent_back");
    const back = await createTodo(product.id, "back from a rest", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, back.id, true);
    await setTodoRest(BY_PLATFORM, back.id, { at: "2000-01-01T00:00:00.000Z", why: "a soak", for: "proving" });
    promised.push(back.id);
    const { w, order } = world();

    await sweep(w);
    expect(order.sort()).toEqual(["passed", "sent back"]);

    // Its promise of room carries the verdict to its admit, which hands it over outside the queue depth.
    reportSessions(id, {
      budget: { memoryBytes: 64 * GiB, reserveBytes: 0 },
      server: "",
      queueDepth: 2,
      sandboxes: ["s-a", "s-b"].map((session) => ({ session, job: "do", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const })),
    });
    const p = doOf(passed, id);
    try {
      expect(await admit(p, undefined, 50)).toBe("cold");
      expect(p.verdict).toBe(true);
      // The one back from a rest still waits in afk behind the full queue.
      await expect(admit(doOf(back, id), undefined, 50)).rejects.toThrow(/no room came free/);
    } finally {
      released(p.sessionId);
      released(`do-${sentBack.id}`);
    }
  });

  it("asks nothing new of a round that lapsed: its Do comes back in its place", async () => {
    const id = await newCell("lapsed");
    kubeCell(id, 2, ["s-a", "s-b"]);
    const product = await productIn(id);
    await verdictOn(product.id, "lapsed", "lapsed");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual([]);
  });
});

describe("under Kubernetes placement, an incident's Do waits behind nothing its incident holds stuck (AFK-7391)", () => {
  it("starts an incident's Do, and revives one, past a full queue that holds every other Do", async () => {
    const id = await newCell("stuck");
    // The queue is full: two Dos' pods wait, as incident AFK-7367's resumed Dos did.
    kubeCell(id, 2, ["s-a", "s-b"]);
    const product = await productIn(id);
    const [fire] = await queued(product.id, "fire", "new work");
    await setTodoIncident(BY_PLATFORM, fire.id, "the line is stuck");
    const back = await createTodo(product.id, "coming back", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, back.id, true);
    await setTodoRest(BY_PLATFORM, back.id, { at: "2000-01-01T00:00:00.000Z", why: "a soak", for: "proving" });
    const burning = await createTodo(product.id, "burning, back", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, burning.id, "the line is stuck");
    await setTodoOnActivity(BY_PLATFORM, burning.id, true);
    await setTodoRest(BY_PLATFORM, burning.id, { at: "2000-01-01T00:00:00.000Z", why: "a soak", for: "proving" });
    promised.push(back.id, burning.id);
    const { w, order } = world();

    await sweep(w);
    expect(order.sort()).toEqual(["burning, back", "fire"]);
    expect(await roomForDo(product.id, "incident")).toBe(true);
    expect(await roomForDo(product.id, "do")).toBe(false);
  });

  it("starts a new Do while the only pod waiting in its cell is one no node there can take", async () => {
    const id = await newCell("nowhere");
    reportSessions(id, {
      budget: { memoryBytes: 0, reserveBytes: 0 },
      server: "",
      queueDepth: 2,
      sandboxes: [{ session: `e-${id}`, job: "explore", mode: "Running" as const, memoryBytes: DO.memoryBytes, node: null, waiting: "room" as const, nowhere: true as const }],
    });
    const product = await productIn(id);
    await queued(product.id, "new work");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual(["new work"]);
  });
});
