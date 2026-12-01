import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM, type Todo } from "@/lib/domain/todos";
import { addCell } from "@/lib/store/bound/cells";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct, getTodo, listDueRests, setTodoIncident, setTodoOnActivity, setTodoRest, updateProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { queuedVerifications, startVerification } from "@/lib/store/bound/verifications";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "../capacity";
import { clearOrders, queue } from "../order-testing";
import { sweep, type SweepWorld } from "../ready-sweep";
import { cellStartReading, OVERDUE_MS, resetStartWatchForTests, watchCellStarts } from "./start-watch";
import { admit, podRank, podReserve, podsLeftIn, promiseDoRoom, releaseDoRoom, released, reportSessions, roomForDo, roomsAtTick, sizeFor, type Placement } from "./sessions";
import type { CellSessionReport } from "./types";

/**
 * A Kubernetes-placed cell's sessions pod limit (AFK-7831): its agent
 * reports each client's limit and the pods its quota counts, and the hub
 * hands no new Do over once only the reserve is left, whatever room its
 * nodes have, so the quota never refuses the pod of a conversation, a role
 * wake or a Do coming back that the reserve holds room for. On 17 Nov 2026
 * Dos filled Dev Squad's namespace to 40 of 40, and the quota refused every
 * session's pod after.
 */
const DO = sizeFor("do", null);

type Sandbox = CellSessionReport["sandboxes"][number];
const running = (session: string, job = "do"): Sandbox => ({ session, job, mode: "Running", memoryBytes: DO.memoryBytes, node: "n1" });

/** A cell placing by Kubernetes with nodes to spare, a deep queue, and its client's namespace holding `used` of `limit` pods. */
function cell(cellId: string, clientId: string, limit: number, used: number, sandboxes: Sandbox[] = []) {
  reportSessions(cellId, {
    budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 },
    server: "",
    queueDepth: 50,
    sandboxes,
    pods: [{ clientId, limit, used }],
  });
}

async function newCell(): Promise<string> {
  return (await addCell(`pods-${Math.random().toString(36).slice(2)}`, `Pods cell ${Math.random().toString(36).slice(2, 8)}`)).id;
}

async function productIn(cellId: string) {
  const client = await createClient(`Pod quota ${Math.random()}`);
  await updateClient(client.id, { cellId });
  const product = await createProduct(`Pod quota ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return { product, clientId: client.id };
}

const placement = (id: string, cellId: string, clientId: string, job: Placement["job"], extra: Partial<Placement> = {}): Placement => ({
  sessionId: id,
  cellId,
  cellName: "Pods cell",
  clientId,
  clientSlug: clientId,
  productId: "p",
  productSlug: null,
  job,
  size: sizeFor(job, null),
  warm: null,
  ...extra,
});

const promised: string[] = [];
const started: string[] = [];

async function queued(productId: string, ...titles: string[]): Promise<Todo[]> {
  const todos: Todo[] = [];
  for (const title of titles) todos.push(await createTodo(productId, title, BY_HUMAN));
  await queue(todos.map((t) => t.id));
  promised.push(...todos.map((t) => t.id));
  return todos;
}

/** The sweep's world on a hub: each tick's room taken by `roomsAtTick`, each start promised its room and only recorded. */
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

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  for (const v of await queuedVerifications()) await startVerification(v.id, `elsewhere-${v.id}`);
  await setLocalCeiling(50);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(() => {
  for (const t of promised.splice(0)) {
    releaseDoRoom(t, "do");
    releaseDoRoom(t, "verify");
  }
  for (const id of started.splice(0)) released(id);
});

describe("the reserve", () => {
  it("is a fifth of the limit, at least 2", () => {
    expect([1, 6, 10, 40, 64].map(podReserve)).toEqual([2, 2, 2, 8, 13]);
  });
});

describe("a Kubernetes-placed cell at its sessions pod limit less the reserve (AFK-7831)", () => {
  it("admits no new Do though its nodes have room and no Do waits, and still starts a conversation, a role wake and an incident's Do", async () => {
    const id = await newCell();
    // 10 pods, a reserve of 2: 8 held, the nodes with room to spare.
    cell(id, "c", 10, 8, [running("d1")]);
    const lines: string[] = [];
    await expect(admit(placement("n1", id, "c", "do", { fresh: true }), (l) => void lines.push(l), 50)).rejects.toThrow(/no room came free/);
    expect(lines).toEqual(["waiting for room in Pods cell, 0 ahead"]);
    started.push("e1", "o1", "i1", "b1");
    expect(await admit(placement("e1", id, "c", "explore"), undefined, 50)).toBe("cold");
    expect(await admit(placement("o1", id, "c", "ops_manager"), undefined, 50)).toBe("cold");
    // Two pods left less those two handed over: none.
    expect(podsLeftIn(id, "c")).toEqual({ left: 0, limit: 10 });
    released("e1");
    released("o1");
    // A Do on an incident and a Do coming back take the reserve's pods, but none past the limit.
    expect(await admit(placement("i1", id, "c", "do", { incident: true }), undefined, 50)).toBe("cold");
    expect(await admit(placement("b1", id, "c", "do"), undefined, 50)).toBe("cold");
    await expect(admit(placement("i2", id, "c", "do", { incident: true }), undefined, 50)).rejects.toThrow(/no room came free/);
    await expect(admit(placement("b2", id, "c", "do"), undefined, 50)).rejects.toThrow(/no room came free/);
  });

  it("starts the waiting new Do once a pod there ends", async () => {
    const id = await newCell();
    cell(id, "c", 10, 8);
    started.push("n1");
    let handed = false;
    const n1 = admit(placement("n1", id, "c", "do", { fresh: true }), undefined, 5_000).then((how) => ((handed = true), how));
    await new Promise((r) => setTimeout(r, 10));
    expect(handed).toBe(false);
    cell(id, "c", 10, 7);
    expect(await n1).toBe("cold");
  });

  it("counts only its own client's pods, and holds nothing where an agent from before reports none", async () => {
    const id = await newCell();
    cell(id, "other", 10, 10);
    started.push("n1", "n2");
    expect(await admit(placement("n1", id, "c", "do", { fresh: true }), undefined, 50)).toBe("cold");
    reportSessions(id, { budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 }, server: "", queueDepth: 50, sandboxes: [] });
    expect(podsLeftIn(id, "c")).toBeNull();
    expect(await admit(placement("n2", id, "c", "do", { fresh: true }), undefined, 50)).toBe("cold");
  });
});

describe("the count of a sessions namespace's pods (AFK-7831)", () => {
  it("covers starts handed over but not yet reported, and counts each once its report holds it", async () => {
    const id = await newCell();
    cell(id, "c", 10, 4);
    started.push("n1", "n2", "n3");
    for (const n of ["n1", "n2", "n3"]) expect(await admit(placement(n, id, "c", "do", { fresh: true }), undefined, 50)).toBe("cold");
    // 4 reported, 3 on their way: 3 left, so a fourth new Do would take one past the reserve's 2.
    expect(podsLeftIn(id, "c")).toEqual({ left: 3, limit: 10 });
    // Once reported running, each is in the agent's count and not counted again.
    cell(id, "c", 10, 7, [running("n1"), running("n2"), running("n3")]);
    expect(podsLeftIn(id, "c")).toEqual({ left: 3, limit: 10 });
  });

  it("holds one sweep tick to the pods left: it hands over no more new Dos than leave the reserve, and starts an incident's Do in the reserve", async () => {
    const id = await newCell();
    const { product, clientId } = await productIn(id);
    // 10 pods, 6 held: 4 left, so two new Dos start and the reserve's 2 stay.
    cell(id, clientId, 10, 6);
    await queued(product.id, "first", "second", "third", "fourth");
    const { w, order } = world();

    await sweep(w);
    expect(order).toEqual(["first", "second"]);
    expect(await roomForDo(product.id, "new")).toBe(false);

    // An incident's Do starts in the reserve, a pod at a time, never past the limit.
    const [fire, blaze, flame] = await queued(product.id, "fire", "blaze", "flame");
    for (const t of [fire, blaze, flame]) await setTodoIncident(BY_PLATFORM, t.id, "the line is stuck");
    await sweep(w);
    expect(order.filter((t) => ["fire", "blaze", "flame"].includes(t))).toHaveLength(2);
    expect(order).not.toContain("third");
    expect(await roomForDo(product.id, "incident")).toBe(false);
  });
});

/** Settles once `admit` hands it over, recording the order starts were handed over in. */
function pending(p: Placement, handed: string[], lines: string[] = []): Promise<"warm" | "cold"> {
  started.push(p.sessionId);
  return admit(p, (l) => void lines.push(l), 5_000).then((how) => (handed.push(p.sessionId), how));
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("a Kubernetes-placed cell at its sessions pod limit (AFK-7832)", () => {
  it("has a conversation and a role wake wait for room rather than fail, and starts each once a pod there ends", async () => {
    const id = await newCell();
    cell(id, "c", 10, 10);
    const handed: string[] = [];
    const lines: string[] = [];
    const chat = pending(placement("c1", id, "c", "explore", { person: true }), handed, lines);
    const wake = pending(placement("r1", id, "c", "ops_manager"), handed, lines);
    await tick();
    // The quota would refuse either pod, so neither is asked for.
    expect(handed).toEqual([]);
    expect(lines).toEqual(["waiting for room in Pods cell", "waiting for room in Pods cell"]);
    cell(id, "c", 10, 9);
    expect(await chat).toBe("cold");
    await tick();
    // One pod ended, and the conversation has it.
    expect(handed).toEqual(["c1"]);
    cell(id, "c", 10, 8);
    expect(await wake).toBe("cold");
    expect(handed).toEqual(["c1", "r1"]);
  });

  it("hands each freed pod over as the cell's priority classes rank the pods: a person's conversation, a role's, a verdict's Do, a Verify, a Do coming back", async () => {
    const id = await newCell();
    cell(id, "c", 10, 10);
    const handed: string[] = [];
    // They come in the reverse of their rank.
    const starts = [
      pending(placement("b1", id, "c", "do"), handed),
      pending(placement("v1", id, "c", "verify"), handed),
      pending(placement("i1", id, "c", "do", { incident: true }), handed),
      pending(placement("r1", id, "c", "ops_manager"), handed),
      pending(placement("c1", id, "c", "explore", { person: true }), handed),
    ];
    await tick();
    expect(handed).toEqual([]);
    for (let used = 9; used >= 5; used--) {
      cell(id, "c", 10, used);
      await tick();
    }
    await Promise.all(starts);
    expect(handed).toEqual(["c1", "r1", "i1", "v1", "b1"]);
  });

  it("ranks starts as the classes do", () => {
    const ranks = [
      podRank({ job: "explore", person: true }),
      podRank({ job: "tech_lead", codebasePass: true, person: true }),
      podRank({ job: "ops_manager" }),
      podRank({ job: "do", verdict: true }),
      podRank({ job: "do", incident: true }),
      podRank({ job: "verify" }),
      podRank({ job: "do" }),
      podRank({ job: "do", fresh: true }),
    ];
    expect(ranks).toEqual([0, 1, 1, 2, 2, 3, 4, 5]);
  });

  it("counts a conversation still waiting for pods past the overdue bound as an overdue start, and a Do waiting for them as none", async () => {
    resetStartWatchForTests();
    const chatCell = await newCell();
    const doCell = await newCell();
    cell(chatCell, "c", 10, 10);
    cell(doCell, "c", 10, 10);
    await expect(admit(placement("c1", chatCell, "c", "explore"), undefined, 50)).rejects.toThrow(/no room came free/);
    await expect(admit(placement("b1", doCell, "c", "do"), undefined, 50)).rejects.toThrow(/no room came free/);
    const later = Date.now() + OVERDUE_MS + 1_000;
    watchCellStarts(
      [
        { id: chatCell, name: "Pods cell", pause: null },
        { id: doCell, name: "Pods cell", pause: null },
      ],
      later,
    );
    expect(cellStartReading(chatCell, later).failing).toBe(true);
    expect(cellStartReading(doCell, later).failing).toBe(false);
    resetStartWatchForTests();
  });
});
