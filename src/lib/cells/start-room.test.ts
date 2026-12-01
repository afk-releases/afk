import { afterEach, describe, expect, it } from "vitest";
import { addCell } from "@/lib/store/bound/cells";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct, updateProduct } from "@/lib/store/bound/products";
import { admit, AdmitTimedOut, checkWaitsForRoom, released, reportSessions, roomForDo, roomsAtTick, sizeFor, type Placement } from "./sessions";
import { startRoom, type RoomAsk } from "./session-queue";
import { state } from "./session-state";
import type { CellSessionReport, RoomJob } from "./types";

/**
 * One room decider for a Kubernetes-placed cell (AFK-5965): `startRoom`,
 * which the ready sweep's promise of room and the hand-over both read. The
 * table is every start the sweep asks about, and a conversation, in each of
 * the cell's states that hold one. Rows marked "changed" are where the
 * sweep's answer, or the hand-over's first pass, read otherwise before.
 */

type Sandbox = CellSessionReport["sandboxes"][number];
const DO = sizeFor("do", null);
const pending = (session: string): Sandbox => ({ session, job: "do", mode: "Running", memoryBytes: DO.memoryBytes, node: null, waiting: "room" });
const conversationWaiting = (session: string): Sandbox => ({ session, job: "explore", mode: "Running", memoryBytes: DO.memoryBytes, node: null, waiting: "room" });

/** The starts the sweep asks room for, and a person's conversation, which only the hand-over asks for. */
const KINDS = ["new", "do", "verdict", "incident", "verify", "conversation"] as const;
type Kind = (typeof KINDS)[number];

type Why = ReturnType<typeof startRoom>;

interface Row {
  name: string;
  /** The cell's client's pods: its limit and the pods its quota counts. */
  pods?: { limit: number; used: number };
  sandboxes?: Sandbox[];
  /** Starts waiting in afk's queue, in the order they came. */
  queued?: { id: string; kind: Kind }[];
  /** A check of no landing's waiting for room there. */
  checkWaits?: boolean;
  /** A landing waiting at the lander for room there, and what the cell owes for landings that landed. */
  landing?: { paced: number };
  /** The cell's budget, where not 64 GiB with no reserve: its reserve, and the Dos' pool where it sizes one (AFK-10246). */
  budget?: CellSessionReport["budget"];
  /** Its unclaimed warm pods. */
  warm?: CellSessionReport["warm"];
  want: Record<Kind, Why>;
}

const OPEN: Record<Kind, Why> = { new: null, do: null, verdict: null, incident: null, verify: null, conversation: null };

const GiB = 1024 ** 3;
const running = (session: string): Sandbox => ({ session, job: "do", mode: "Running", memoryBytes: DO.memoryBytes, node: "n1" });
/** A standing role's session, at a role's 1.5 GiB. */
const role = (session: string, mode: Sandbox["mode"]): Sandbox => ({ session, job: "tech_lead", mode, memoryBytes: 1.5 * GiB, node: mode === "Running" ? "n1" : null });
/** A pool of 12 GiB nodes, at `nodes` of its most of 2. */
const pool = (nodes: number): NonNullable<CellSessionReport["budget"]["pools"]> => ({ burst: { nodeBytes: 12 * GiB, mostNodes: 2, nodes: ["n1", "n2"].slice(0, nodes) } });

const ROWS: Row[] = [
  { name: "an empty cell takes every start", want: OPEN },
  // Changed: the sweep held a Verify once the queue depth of Dos waited, where the hand-over takes it at once.
  { name: "its queue depth of Dos waiting for a node holds a new Do and a Do coming back, and nothing else (Verify changed)", sandboxes: [pending("w1"), pending("w2")], want: { ...OPEN, new: "room", do: "room" } },
  // Changed for the hand-over: it held a new Do on an incident at the reserve, where `podsHold` and the sweep hold an incident's Do only once none is left.
  { name: "its client's pods down to the reserve hold a new Do alone, not a new one on an incident (changed for the hand-over)", pods: { limit: 10, used: 8 }, want: { ...OPEN, new: "pods" } },
  { name: "none of its client's pods left holds every start", pods: { limit: 10, used: 10 }, want: { new: "pods", do: "pods", verdict: "pods", incident: "pods", verify: "pods", conversation: "pods" } },
  // Changed: the sweep didn't read the starts waiting for a pod ahead of it (podsAhead), the tick's verdict and incident path included.
  {
    name: "a person's conversation waiting in afk for a pod holds every start ranked below it (changed for the sweep)",
    pods: { limit: 10, used: 9 },
    queued: [{ id: "q-conv", kind: "conversation" }],
    want: { new: "pods", do: "pods", verdict: "pods", incident: "pods", verify: "pods", conversation: "pods" },
  },
  {
    name: "a Verify waiting in afk for a pod holds the Dos coming back and the new ones, not a Do back for its verdict (changed for the sweep)",
    pods: { limit: 10, used: 9 },
    queued: [{ id: "q-verify", kind: "verify" }],
    want: { new: "pods", do: "pods", verdict: null, incident: null, verify: "pods", conversation: null },
  },
  // Changed: the sweep counted new Dos waiting in afk's queue toward the depth; the hand-over puts a Do coming back ahead of them,
  // and a new Do behind them is held for the queue, no longer for room. The hand-over's first pass held the Do coming back too.
  {
    name: "a new Do waiting in afk's queue holds a new Do behind it, and a Do coming back goes ahead of it (changed)",
    sandboxes: [pending("w1")],
    queued: [{ id: "q-new", kind: "new" }],
    want: { ...OPEN, new: "queue" },
  },
  {
    name: "a Do coming back waiting in afk's queue holds every other Do that isn't back for its verdict or an incident",
    queued: [{ id: "q-back", kind: "do" }],
    want: { ...OPEN, new: "queue", do: "queue" },
  },
  { name: "a check waiting for room holds a new Do", checkWaits: true, want: { ...OPEN, new: "finish" } },
  { name: "a landing waiting for room holds a new Do while the cell owes none", landing: { paced: 0 }, want: { ...OPEN, new: "finish" } },
  { name: "a landing waiting for room lets a new Do through once one landed", landing: { paced: 1 }, want: OPEN },
  { name: "a conversation's pod waiting for room holds a new Do", sandboxes: [conversationWaiting("w-conv")], want: { ...OPEN, new: "finish" } },
  // A cell whose pool can't add a node keeps its reserve beside its Dos (AFK-10246): a Do that would take it waits in afk, and
  // every conversation, Verify and Do back for its verdict or an incident's still goes, into that room.
  {
    name: "a cell sizing no pool keeps its reserve: a Do that would take it is held, and nothing else (AFK-10246)",
    budget: { memoryBytes: 12 * GiB, reserveBytes: 4 * GiB },
    sandboxes: [running("r1")],
    want: { ...OPEN, new: "kept", do: "kept" },
  },
  { name: "a cell sizing no pool hands a Do over while the reserve stays free beside it", budget: { memoryBytes: 13 * GiB, reserveBytes: 4 * GiB }, sandboxes: [running("r1")], want: OPEN },
  { name: "a Do waiting for a node holds the reserve's room as a running one does", budget: { memoryBytes: 12 * GiB, reserveBytes: 4 * GiB }, sandboxes: [pending("w1")], want: { ...OPEN, new: "kept", do: "kept" } },
  {
    name: "its unclaimed warm pods count beside its Dos",
    budget: { memoryBytes: 13 * GiB, reserveBytes: 4 * GiB },
    sandboxes: [running("r1")],
    warm: [{ clientId: "c", pool: "warm-conversation", ready: 1, total: 1 }],
    want: { ...OPEN, new: "kept", do: "kept" },
  },
  // Every session there counts beside its Dos, not only the Dos (AFK-10764): a role's pod running holds its room on the nodes.
  {
    name: "a role's running session counts beside its Dos (AFK-10764)",
    budget: { memoryBytes: 13 * GiB, reserveBytes: 4 * GiB },
    sandboxes: [running("r1"), role("tl", "Running")],
    want: { ...OPEN, new: "kept", do: "kept" },
  },
  { name: "a suspended role's session holds no room", budget: { memoryBytes: 13 * GiB, reserveBytes: 4 * GiB }, sandboxes: [running("r1"), role("tl", "Suspended")], want: OPEN },
  { name: "with only a role's session there, a Do goes however little the reserve leaves", budget: { memoryBytes: 6 * GiB, reserveBytes: 4 * GiB }, sandboxes: [role("tl", "Running")], want: OPEN },
  {
    name: "a pool at its most counts a role's session on it beside its Dos (AFK-10764)",
    budget: { memoryBytes: 0, reserveBytes: 5 * GiB, pools: pool(2) },
    sandboxes: [running("r1"), running("r2"), { ...role("tl", "Running"), pool: "burst" }],
    want: { ...OPEN, new: "kept", do: "kept" },
  },
  {
    name: "a pool at its most leaves out a role's session and the warm pods on its steady pool",
    budget: { memoryBytes: 0, reserveBytes: 5 * GiB, pools: { ...pool(2), steady: { nodeBytes: 10 * GiB, mostNodes: 1, nodes: ["s1"] } } },
    sandboxes: [running("r1"), running("r2"), { ...role("tl", "Running"), pool: "steady", node: "s1" }],
    warm: [{ clientId: "c", pool: "warm-conversation", ready: 1, total: 1 }],
    want: OPEN,
  },
  { name: "with no Do there, a Do goes however little the reserve leaves", budget: { memoryBytes: 6 * GiB, reserveBytes: 4 * GiB }, want: OPEN },
  { name: "a cell keeping no reserve holds no Do for one", budget: { memoryBytes: 9 * GiB, reserveBytes: 0 }, sandboxes: [running("r1")], want: OPEN },
  { name: "a pool at its most keeps the reserve on each node", budget: { memoryBytes: 0, reserveBytes: 8 * GiB, pools: pool(2) }, sandboxes: [running("r1"), running("r2")], want: { ...OPEN, new: "kept", do: "kept" } },
  { name: "a pool that can still add a node keeps none, as before", budget: { memoryBytes: 0, reserveBytes: 8 * GiB, pools: pool(1) }, sandboxes: [running("r1"), running("r2")], want: OPEN },
];

const made: string[] = [];
const landings = new Map<string, string>();
const pacedCells: string[] = [];
state.landingWaits = () => landings;

afterEach(() => {
  for (const id of made.splice(0)) {
    state.queued.delete(id);
    checkWaitsForRoom("", id, false);
    released(id);
  }
  landings.clear();
  for (const cellId of pacedCells.splice(0)) state.paced!.delete(cellId);
});

function placement(sessionId: string, cellId: string, clientId: string, kind: Kind): Placement {
  const job = kind === "verify" ? "verify" : kind === "conversation" ? "explore" : "do";
  return {
    sessionId,
    cellId,
    cellName: "Room cell",
    clientId,
    clientSlug: clientId,
    productId: "p",
    productSlug: null,
    job,
    size: sizeFor(job, null),
    warm: null,
    ...(kind === "new" || kind === "incident" ? { fresh: true } : {}),
    ...(kind === "verdict" ? { verdict: true } : {}),
    ...(kind === "incident" ? { incident: true } : {}),
    ...(kind === "conversation" ? { person: true as const } : {}),
  };
}

async function setUp(row: Row): Promise<{ cellId: string; clientId: string; productId: string }> {
  const cellId = (await addCell(`room-${Math.random().toString(36).slice(2)}`, `Room cell ${Math.random().toString(36).slice(2, 8)}`)).id;
  const client = await createClient(`Room ${Math.random()}`);
  await updateClient(client.id, { cellId });
  const product = await createProduct(`Room ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  reportSessions(cellId, {
    budget: row.budget ?? { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 },
    server: "",
    queueDepth: 2,
    sandboxes: row.sandboxes ?? [],
    ...(row.warm ? { warm: row.warm.map((w) => ({ ...w, clientId: client.id })) } : {}),
    ...(row.pods ? { pods: [{ clientId: client.id, ...row.pods }] } : {}),
  });
  for (const q of row.queued ?? []) {
    state.queued.set(q.id, placement(q.id, cellId, client.id, q.kind));
    made.push(q.id);
  }
  if (row.checkWaits) {
    checkWaitsForRoom(cellId, `check-${cellId}`, true);
    made.push(`check-${cellId}`);
  }
  if (row.landing) {
    landings.set(`landing-${cellId}`, cellId);
    pacedCells.push(cellId);
    if (row.landing.paced) state.paced!.set(cellId, row.landing.paced);
    else state.paced!.delete(cellId);
  }
  return { cellId, clientId: client.id, productId: product.id };
}

/** The hand-over's first pass for this start: handed over, or queued and timed out at once. */
async function handedOver(p: Placement): Promise<boolean> {
  made.push(p.sessionId);
  try {
    await admit(p, undefined, -1);
    return true;
  } catch (e) {
    if (e instanceof AdmitTimedOut) return false;
    throw e;
  }
}

describe("one room decider for a Kubernetes-placed cell (AFK-5965)", () => {
  for (const row of ROWS) {
    it(`table: ${row.name}`, async () => {
      const { cellId, clientId } = await setUp(row);
      const got = Object.fromEntries(KINDS.map((k) => [k, startRoom({ ...placement(`ask-${k}`, cellId, clientId, k), sessionId: "" } satisfies RoomAsk)]));
      expect(got).toEqual(row.want);
    });
  }

  for (const row of ROWS) {
    it(`the sweep's answer agrees with the hand-over's first pass: ${row.name}`, async () => {
      for (const kind of KINDS) {
        const { cellId, clientId, productId } = await setUp(row);
        const sweep = kind === "conversation" ? null : await roomForDo(productId, kind as RoomJob);
        const hand = await handedOver(placement(`start-${kind}-${cellId}`, cellId, clientId, kind));
        expect({ kind, hand }).toEqual({ kind, hand: row.want[kind] === null });
        if (sweep !== null) expect({ kind, sweep }).toEqual({ kind, sweep: hand });
      }
    });
  }

  // The tick answers a Do back for its verdict, and an incident's, by the decider alone, ahead of the cells it closes.
  for (const row of ROWS) {
    it(`the tick's verdict and incident answer is the decider's: ${row.name}`, async () => {
      const { productId } = await setUp(row);
      const tick = roomsAtTick();
      const got = { verdict: await tick(productId, "verdict"), incident: await tick(productId, "incident") };
      expect(got).toEqual({ verdict: row.want.verdict === null, incident: row.want.incident === null });
    });
  }
});
