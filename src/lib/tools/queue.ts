import { z } from "zod";
import { restsOver } from "../activity";
import { placedBeside } from "../cells/room-ends";
import { state } from "../cells/session-state";
import { readsByDate } from "../history/reach";
import { killSwitchEngaged } from "../kill-switch-engaged";
import { liveSessions } from "../live-sessions";
import { sharedOrders } from "../order-read";
import { readPools, type PoolWorld } from "../pool-read";
import { forTodo, readQueue, type QueueReader, type QueueWorld } from "../queue-read";
import { callerFor, requireRead, type Caller } from "../reach";
import { currentQueueStatus, queuedStands } from "../ready-sweep";
import { callerSight } from "../ref-sight";
import { cellsOfProducts, clientsServedBy } from "../capacity";
import { getProduct, getTodo, incidentWaitsOf, todosByIds } from "../store/bound/products";
import { getSession, sessionsByIds } from "../store/bound/sessions";
import { latestSweepHoldOf } from "../store/bound/sweep-holds";
import { defTool, type HarnessTool } from "../harness-tool";
import type { HarnessSession } from "../domain/sessions";
import type { Product } from "../domain/products";

/**
 * `read_queue` (AFK-14642): why a product's work waits, in afk's own
 * reasons (`queue-read.ts`). Served to explorations and roles alone
 * (`readsByDate`), at product and at client altitude, and refused to anyone
 * else who reaches it.
 */

export const READ_QUEUE_REFUSAL = "read_queue serves explorations and roles, not a Do, a Verify, a Chat, a pass or a conversation's reader";

export const READ_QUEUE_DESCRIPTION = `Read why a product's work is or isn't starting, in afk's own reasons, as its ready sweep met them at its last tick: \`sweep\` (the kill switch, the sweep failing, or afk just restarted), how much is \`queued\`, \`live\` and \`stalled\`, when its order runs out (\`runOutAt\`), the \`next\` todo the sweep would start with the \`hold\` it meets, \`since\` when the product's work has waited on that kind of hold, the todos in its order the sweep can't start yet (\`outside\`, each with why), its parked Dos waiting to come back (\`parked\`, each with the hold its revive meets), its open \`incidents\` with why each waits, and the \`room\` of the cell that serves it: your client's sessions placed there (working or idle, and which idle ones afk may end for room) and those waiting for room. Each hold has its kind and its words; where work or accounts belong to other clients, the words leave them out, and a count across a cell is given only where the cell serves your client alone. A parked Do's own rest line is that Do's words when it parked, not why it waits now: answer from this. With \`todo_id\`, only what names that todo. Served to explorations and roles only.`;

/** Each session's name, and the client it is on: its own, its product's, or its todo's product's. */
async function sessionsOf(ids: string[], pools: Promise<PoolWorld>): Promise<Map<string, { name: string; clientId: string | null }>> {
  const rows = [...(await sessionsByIds(ids)).values()];
  const onTodos = rows.filter((s) => s.altitude === "todo").map((s) => s.attachId);
  const todos = onTodos.length > 0 ? await todosByIds(onTodos) : new Map<string, { productId: string }>();
  const world = await pools;
  const productOf = (s: HarnessSession) => (s.altitude === "product" ? s.attachId : (todos.get(s.attachId)?.productId ?? null));
  const clientOf = (s: HarnessSession) => {
    const productId = productOf(s);
    return s.altitude === "client" ? s.attachId : productId && world.clientOf({ kind: "product", id: productId });
  };
  return new Map(rows.map((s) => [s.id, { name: s.ref ?? s.title, clientId: clientOf(s) }]));
}

/** A live session as the room picture reads it. */
function liveOf(id: string): ReturnType<QueueWorld["live"]> {
  const s = liveSessions.get(id);
  return s ? { status: s.status, since: s.statusSince, mayEndForRoom: () => s.mayEndForRoom() } : null;
}

/** The real reads, each made once per call; `pools` is the one pool read the parked Dos' admission shares (AFK-14642). */
function realWorld(now: number): QueueWorld {
  const pools = readPools(now);
  return {
    status: currentQueueStatus,
    pools,
    killSwitch: killSwitchEngaged,
    sweepHold: latestSweepHoldOf,
    orders: sharedOrders,
    cell: async (product) => (await cellsOfProducts([product])).get(product.id) ?? null,
    served: async (cell) => (await clientsServedBy(cell)).map((c) => c.id),
    rests: () => restsOver(now),
    stand: queuedStands(pools, undefined, now),
    incidentWaits: incidentWaitsOf,
    report: (cellId) => state.reports.get(cellId) ?? null,
    beside: (cellId) => placedBeside(cellId),
    live: liveOf,
    sessions: (ids) => sessionsOf(ids, pools),
  };
}

/** The reader as the cut needs it: afk's own sessions, and a call with no session behind it, read uncut. */
function readerOf(caller: Caller): QueueReader {
  const sight = callerSight(caller);
  return caller.kind === "session" ? { platform: caller.platform, sight, clientId: caller.clientId } : { platform: true, sight, clientId: null };
}

/** A todo named by ref or id, as its ref. */
async function refOf(todoId: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(todoId)) return todoId;
  return (await getTodo(todoId))?.ref ?? todoId;
}

/** The product a call reads, within the session's reach, or why not. */
async function productFor(sessionId: string, own: string | undefined, named: string | undefined): Promise<{ product: Product; caller: Caller }> {
  const self = await getSession(sessionId);
  if (!readsByDate(self?.job)) throw new Error(READ_QUEUE_REFUSAL);
  const productId = named ?? own;
  if (!productId) throw new Error("read_queue: name the product with product_id");
  const caller = await callerFor(sessionId, own);
  await requireRead(caller, { productId }, { what: `Read the queue of product ${productId}` });
  const product = await getProduct(productId);
  if (!product) throw new Error(`read_queue: no product with id ${productId}; list_products gives the ids`);
  return { product, caller };
}

export function queueTools(opts: { productId?: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "read_queue",
      READ_QUEUE_DESCRIPTION,
      {
        product_id: opts.productId
          ? z.string().min(1).optional().describe("Another product's id, within this session's reach; this session's own product when left out")
          : z.string().min(1).describe("The product's id, from list_products"),
        todo_id: z.string().min(1).optional().describe("A todo's ref or id: only what names it"),
      },
      async ({ product_id, todo_id }) => {
        const { product, caller } = await productFor(opts.sessionId, opts.productId, product_id);
        const now = Date.now();
        const answer = await readQueue(realWorld(now), product, readerOf(caller), now);
        if (!todo_id) return JSON.stringify(answer);
        const ref = await refOf(todo_id);
        return JSON.stringify(forTodo(answer, ref) ?? { product: answer.product, todo: ref, line: `Nothing in afk's queue for ${answer.product} names ${ref}: it is not queued, outside the order's candidates, parked or an incident here.` });
      },
    ),
  ];
}
