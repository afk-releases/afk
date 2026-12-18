import { listCells } from "./store/bound/cells";
import { listClients } from "./store/bound/clients";
import { listAllOpenDeferredQuestions } from "./store/bound/deferred-questions";
import { listProductNames, todosByIds, todosByRefs } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { runningVerifications } from "./store/bound/verifications";
import { cardCountsOf, storedCardCounts } from "./deferred-questions";
import { ceilingOf, localCell, weightsOf } from "./capacity";
import { hrefsForSessions } from "./session-where";
import { onHub } from "./hub";
import { normalizeRef } from "./refs";
import { landingsHere, slotHoldersOf } from "./slots";
import { type DeferredQuestion } from "./domain/cards";
import { type WorkingCell, type WorkingRead, type WorkingRow } from "./domain/chrome-status";
import { ROLE_LABEL, type RoleJob, type SessionJob } from "./domain/jobs";
import { type ProductName } from "./domain/products";
import { isLiveStatus, isRetiredMode, isRoleJob, type HarnessSession, type SessionStatus } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import type { Cell } from "./cells/types";

/**
 * What "working" means on the status bar and Overview (AFK-1274): a session
 * doing something now, whatever its job. Live, mid-turn or compacting or
 * retrying an outage it will come back from — and never idle, and never
 * waiting on a person: a permission card, or a stored card in the Inbox,
 * is the Inbox's to count.
 */
export function isWorking(status: SessionStatus, asks: number): boolean {
  if (!isLiveStatus(status) || asks > 0) return false;
  return status !== "idle" && status !== "awaiting_permission";
}

/** What the Working menu calls each job that is no standing role's. */
const JOB_WORD: Record<Exclude<SessionJob, RoleJob>, string> = {
  do: "Do",
  explore: "Exploration",
  architecture: "Codebase pass",
  ux: "UX pass",
  verify: "Verify",
  click_op: "Click op driver",
  go_ahead: "Go-ahead check",
  conversation: "Conversation",
};

/** A job as the Working menu names it: Do, Exploration, Security lead… */
export function jobWord(job: SessionJob): string {
  return isRoleJob(job) ? ROLE_LABEL[job] : JOB_WORD[job];
}

/** One live session as `isWorking` reads it, with what it holds of itself from birth, where it does (AFK-726). */
export interface LiveWorkingView {
  id: string;
  status: SessionStatus;
  /** A Do only answering another's questions holds no slot (AFK-673). */
  wokenByRoute?: boolean;
  known?: { altitude: string; attachId: string; mode: HarnessSession["mode"] } | null;
}

/**
 * A working session, with where it runs: its product (null for a client's
 * exploration) and client, and whether it is a Do holding a slot.
 */
export interface WorkingSession {
  session: HarnessSession;
  productId: string | null;
  clientId: string | null;
  /** A Do holding a slot: the Working menu's filled square. */
  slot: boolean;
  ref: string | null;
  title: string;
}

/**
 * The working sessions among `live` (AFK-1274), each with its product,
 * client and whether it holds a Do slot. Reads in one pass, whatever how
 * many are working (AFK-2177): the open questions, the rows, the todos the
 * live sessions say they are on and those the questions are on, and every
 * product's client, together, and then the todos of any session whose
 * identity the map hasn't read yet.
 */
export async function workingSessions(live: LiveWorkingView[], asks?: Map<string, number>): Promise<WorkingSession[]> {
  const maybe = live.filter((s) => isWorking(s.status, 0));
  const questionsRead = (async () => (asks ? [] : await listAllOpenDeferredQuestions()))();
  const [open, rows, known, products] = await Promise.all([
    questionsRead,
    sessionsByIds(maybe.map((s) => s.id)),
    questionsRead.then((qs) => todosByIds([...knownTodoIds(maybe), ...questionTodoIds(qs)])),
    listProductNames(),
  ]);
  const todos = await withMissingTodos(rows, known);
  return workingOf(live, asks ?? cardCountsOf(open, rows, todos), rows, todos, new Map(products.map((p) => [p.id, p])));
}

/** The todos the open questions are on, whose state says whether anybody waits on them. */
function questionTodoIds(open: DeferredQuestion[]): string[] {
  return open.flatMap((q) => (q.todoId ? [q.todoId] : []));
}

/** The todos the live sessions say they are on. */
function knownTodoIds(live: LiveWorkingView[]): string[] {
  return live.flatMap((s) => (s.known?.altitude === "todo" ? [s.known.attachId] : []));
}

/** `todos`, with any todo session among `rows` is on that it lacks read in one statement, and none read where it lacks none. */
async function withMissingTodos(rows: Map<string, HarnessSession>, todos: Map<string, Todo>): Promise<Map<string, Todo>> {
  const missing = [...rows.values()].filter((r) => r.altitude === "todo" && !todos.has(r.attachId)).map((r) => r.attachId);
  if (missing.length === 0) return todos;
  for (const [id, t] of await todosByIds(missing)) todos.set(id, t);
  return todos;
}

/** The working sessions among `live`, given what `workingSessions` reads. */
function workingOf(
  live: LiveWorkingView[],
  cards: Map<string, number>,
  rows: Map<string, HarnessSession>,
  todos: Map<string, Todo>,
  products: Map<string, ProductName>,
): WorkingSession[] {
  const out: WorkingSession[] = [];
  for (const s of live) {
    if (!isWorking(s.status, cards.get(s.id) ?? 0)) continue;
    const row = rows.get(s.id);
    if (!row) continue;
    if (row.altitude === "client") {
      out.push({ session: row, productId: null, clientId: row.attachId, slot: false, ref: row.ref, title: row.title });
      continue;
    }
    const todo = row.altitude === "todo" ? todos.get(row.attachId) : undefined;
    const productId = row.altitude === "todo" ? (todo?.productId ?? null) : row.attachId;
    out.push({
      session: row,
      productId,
      clientId: productId ? (products.get(productId)?.clientId ?? null) : null,
      slot: row.altitude === "todo" && !isRetiredMode(row.mode) && !s.wokenByRoute,
      ref: todo?.ref ?? row.ref,
      title: todo?.title ?? row.title,
    });
  }
  return out;
}

/** How many sessions are working now: the status bar's Working pill. */
export async function workingCount(live: LiveWorkingView[]): Promise<number> {
  const cards = await storedCardCounts();
  return live.filter((s) => isWorking(s.status, cards.get(s.id) ?? 0)).length;
}

/**
 * The Working menu's read (AFK-1274): one block per cell, then per client
 * where the cell serves more than one with work, then each working
 * session. A cell's `doSlots` counts what holds a slot there, the idle Dos
 * included, as its pips do: on the local cell that is the one count the
 * ready sweep reads (AFK-2287), live Verifies and running landings with its
 * Dos; on a hosted cell, whose room is memory, its live Dos. Its rows are
 * the working sessions, and each running landing holding a slot.
 * Read when the menu opens, so the status poll carries only the count.
 *
 * Every read is made once for the lot, whatever how many sessions are
 * working, and side by side (AFK-2177): the open questions; the rows of
 * the live sessions and the landings' askers; the todos those sessions, the
 * Verifies and the questions are on; the landings' todos by ref; every
 * product and client; and the cells with their weights. Only the todos of a session whose identity the map hasn't
 * read wait for its row.
 */
export async function workingRead(live: LiveWorkingView[]): Promise<WorkingRead> {
  // Reads that others wait on, started at once and each awaited once below.
  const verificationsRead = (async () => await runningVerifications())();
  const landingsRead = landingsHere();
  const localRead = localCell();
  const clientsRead = (async () => await listClients())();
  const questionsRead = (async () => await listAllOpenDeferredQuestions())();
  const [open, rows, known, landingTodos, products, clients, local, hosted, localWeights, verifications, running] = await Promise.all([
    questionsRead,
    // Every live session's row, for the working ones and the slots of any
    // the map hasn't read yet, and each landing's asker's.
    landingsRead.then((ls) =>
      sessionsByIds([...live.filter((s) => isLiveStatus(s.status)).map((s) => s.id), ...ls.flatMap((l) => (l.sessionId ? [l.sessionId] : []))]),
    ),
    Promise.all([verificationsRead, questionsRead]).then(([vs, qs]) =>
      todosByIds([...knownTodoIds(live.filter((s) => isLiveStatus(s.status))), ...vs.map((v) => v.todoId), ...questionTodoIds(qs)]),
    ),
    landingsRead.then((ls) => todosByRefs(ls.map((l) => l.ref))),
    listProductNames(),
    clientsRead,
    localRead,
    localRead.then(async (c) => (c ? null : await listCells())),
    Promise.all([localRead, clientsRead]).then(([c, every]) => (c ? weightsOf(c, every) : null)),
    verificationsRead,
    landingsRead,
  ]);
  const todos = await withMissingTodos(rows, known);
  const productsById = new Map(products.map((p) => [p.id, p]));
  const clientsById = new Map(clients.map((c) => [c.id, c]));
  const sessions = workingOf(live, cardCountsOf(open, rows, todos), rows, todos, productsById);
  const cells: Cell[] = local ? [local] : hosted!;
  const cellsById = new Map(cells.map((c) => [c.id, c]));
  // As `cellOfProduct` says it: the local cell off a hub, and on one the
  // product's client's cell, where it is one there is.
  const cellOf = (w: Pick<WorkingSession, "productId" | "clientId">): string | null => {
    if (local) return local.id;
    if (w.productId) {
      const client = clientsById.get(productsById.get(w.productId)?.clientId ?? "");
      return client?.cellId && cellsById.has(client.cellId) ? client.cellId : null;
    }
    return w.clientId ? (clientsById.get(w.clientId)?.cellId ?? null) : null;
  };
  // Everything holding a slot, by cell and client, idle Dos included.
  const slots = new Map<string, Map<string, number>>();
  const hold = (productId: string) => {
    const clientId = productsById.get(productId)?.clientId ?? "";
    const cellId = cellOf({ productId, clientId });
    if (!cellId) return null;
    const byClient = slots.get(cellId) ?? new Map<string, number>();
    byClient.set(clientId, (byClient.get(clientId) ?? 0) + 1);
    slots.set(cellId, byClient);
    return { cellId, clientId };
  };
  const holders = slotHoldersOf(live, { rows, verifications, landings: running, todos });
  // Only the local cell has slots for a Verify or a landing to hold.
  const verifies = local ? holders.verifies : [];
  const landings = local ? holders.landings : [];
  for (const d of holders.dos) {
    const productId = todos.get(d.todoId)?.productId ?? null;
    if (productId && rows.has(d.sessionId)) hold(productId);
  }
  for (const v of verifies) {
    const productId = todos.get(v.todoId)?.productId ?? null;
    if (productId) hold(productId);
  }
  // A running landing is a row of its own, opening its todo's card on
  // Activity; one an exploration or a role asked for opens that session.
  const asked = landings.map((l) => {
    const todo = landingTodos.get(normalizeRef(l.ref));
    const mine = todo?.productId === l.productId ? todo : null;
    return { l, mine, asker: !mine && l.sessionId ? (rows.get(l.sessionId) ?? null) : null };
  });
  const hrefs = await hrefsForSessions([...sessions.map((w) => w.session), ...asked.flatMap((a) => (a.asker ? [a.asker] : []))], {
    products,
    clients,
    todos,
  });
  const landingRows: { cellId: string; clientId: string; row: WorkingRow }[] = [];
  for (const { l, mine, asker } of asked) {
    const at = hold(l.productId);
    if (!at) continue;
    landingRows.push({
      ...at,
      row: {
        id: l.id,
        ref: l.ref,
        title: mine?.title ?? asker?.title ?? `${l.repoName} · ${l.branch}`,
        job: "landing",
        slot: true,
        href: mine ? activityHref(mine.ref) : asker ? (hrefs.get(asker.id) ?? null) : null,
      },
    });
  }
  const verifying = new Set(verifies.map((v) => v.sessionId));
  const shown = cells.flatMap((cell) => {
    const mine: { clientId: string; row: WorkingRow }[] = [];
    for (const w of sessions) {
      if (cellOf(w) !== cell.id) continue;
      const row = rowOf(w, hrefs.get(w.session.id) ?? null);
      mine.push({ clientId: w.clientId ?? "", row: verifying.has(w.session.id) ? { ...row, slot: true } : row });
    }
    for (const l of landingRows) if (l.cellId === cell.id) mine.push(l);
    const bySlot = slots.get(cell.id) ?? new Map<string, number>();
    const doSlots = [...bySlot.values()].reduce((n, c) => n + c, 0);
    return mine.length === 0 && doSlots === 0 ? [] : [{ cell, mine, bySlot, doSlots }];
  });
  // A hosted cell's weights are its own clients', one read each, side by side.
  const weights = await Promise.all(shown.map(({ cell }) => (cell.kind === "local" && localWeights ? localWeights : weightsOf(cell))));
  // A hosted cell placed by Kubernetes says its pods' running and waiting (AFK-2627).
  const cellQueue = local ? null : (await import("./cells/sessions")).cellQueue;
  const blocks: WorkingCell[] = shown.map(({ cell, mine, bySlot, doSlots }, i) => {
    const clientIds = [...new Set(mine.map((m) => m.clientId))];
    const queue = cellQueue?.(cell.id) ?? null;
    return {
      id: cell.id,
      name: cell.name,
      kind: cell.kind,
      ceiling: ceilingOf(cell),
      doSlots,
      ...(queue ? { queue: { running: queue.running, waiting: queue.waiting } } : {}),
      clients: clientIds
        .map((id) => ({
          id,
          name: clientsById.get(id)?.name ?? "",
          weight: weights[i].get(id) ?? null,
          doSessions: bySlot.get(id) ?? 0,
          sessions: mine
            .filter((m) => m.clientId === id)
            // What holds a slot first, then everything else.
            .sort((a, b) => Number(b.row.slot) - Number(a.row.slot))
            .map((m) => m.row),
        }))
        // The heaviest first, as the cell gives them its room.
        .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || a.name.localeCompare(b.name)),
    };
  });
  return { hub: onHub(), cells: blocks };
}

/** A todo's card on Activity, where a running landing's row opens. */
function activityHref(ref: string): string {
  return `/activity?todo=${encodeURIComponent(ref)}`;
}

function rowOf(w: WorkingSession, href: string | null): WorkingRow {
  return { id: w.session.id, ref: w.ref, title: w.title, job: jobWord(w.session.job), slot: w.slot, href };
}
