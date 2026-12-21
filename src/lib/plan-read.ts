import { epicsByIds } from "./store/bound/epics";
import { planTodos } from "./store/bound/measures";
import { inCountedCall } from "./store/connection";
import { getProduct, incidentWaitsOf, listProductNames } from "./store/bound/products";
import { lastEventAtBySession, listSessionsOnTodos } from "./store/bound/sessions";
import { projectionReads } from "./projection-reads";
import type { PlanTodoRow } from "./store/measures";
import { cellSchedules } from "./order-horizon";
import { scheduleOf } from "./schedule-failed";
import { keptTried } from "./schedule-kept";
import type { Standing } from "./domain/activity";
import type { TodoSessionSummary } from "./domain/sessions";
import type { ListedTodo } from "./domain/todos";
import { quietSince } from "./activity";
import { standingOf } from "./standing";
import { standingFactsFor } from "./standing-read";
import { waitsOnWords } from "./wait-kinds";
import { planTeams } from "./plan-teams";
import { stoppedWords } from "./stop-words";
import { epicHref } from "./session-where";
import { liveTodoSessionsFor } from "./todo-maps";
import { isMilestone, ownerElsewhere, rowName, rowOf, rowOwner, upkeepLane, UPKEEP, waitingForWork, type RowKey } from "./order";
import { sharedOrders } from "./order-read";
import { drawn, projectionAverages } from "./projection";
import {
  dayMonth,
  todoStateWords,
  orderTodos,
  sinceDay,
  type PlanDone,
  type PlanLead,
  type PlanEpic,
  type PlanIncident,
  type WholePlanPayload,
  type PlanRow,
  type PlanTodo,
  type PlanTodoBar,
  type PlanTodoState,
} from "./plan-rows";
import { hiddenLine } from "./hidden-line";
import { opening } from "./hold-words";
import { incidentWaitFor, rowFor, waitsFor } from "./ref-sight";
import { EVERYTHING, seesProduct, type Sight } from "./sight";

/**
 * One product's Plan as the page draws it (AFK-3592; the Roadmap's before it,
 * AFK-1185): its rows from the order (P3, `order-read.ts`), each row's bar
 * from its cell's schedule (AFK-1445, `order-horizon.ts`), upkeep's stream
 * and share, and the words each row and todo is named by. Every product's
 * order is read, since a need may be placed on another product.
 */

const DAY = 86_400_000;

/**
 * The product's todos, open and closed (AFK-1446), read at most once a
 * minute: a what-if redraw at a tried pace asks again with nothing new to say.
 */
const TODOS_TTL_MS = 60_000;
const todosCache = new Map<string, { at: number; read: Promise<PlanTodoRow[]> }>();
function todosOf(productId: string, now: number): Promise<PlanTodoRow[]> {
  // A suite counting statements measures the read, never the cache: a refresh beside the count could have refilled it (AFK-10053).
  if (inCountedCall()) return planTodos(productId).then((r) => r);
  const hit = todosCache.get(productId);
  if (hit && Math.abs(now - hit.at) < TODOS_TTL_MS) return hit.read;
  // Chained, as the store's surface asks of a call not awaited here: whoever reads the cache awaits it.
  const read = planTodos(productId).then((r) => r);
  read.catch(() => todosCache.delete(productId));
  todosCache.set(productId, { at: now, read });
  return read;
}

/** Forget every product's todos read, so the next reading reads them afresh: for tests. */
export function forgetPlanTodos(): void {
  todosCache.clear();
}

/**
 * A todo on Activity as its row on Plan says it (AFK-1509): its standing
 * (AFK-2011) in the row's words, so it reads as its card does — working,
 * needs you, queued until a slot frees, the flow column it sleeps in,
 * resting on the clock or on another todo. `seen` is false where its wait
 * names work the reader can't see (AFK-1455), whose words `t` already says.
 */
export function activityRowState(
  t: ListedTodo,
  seen: boolean,
  st: Extract<Standing, { kind: "activity" }>,
  s: TodoSessionSummary | null,
  since: () => string,
): PlanTodoState {
  if (s) {
    const line = seen ? (s.rest?.line ?? null) : null;
    if (st.card === "working") return { kind: "working" };
    if (st.card === "needs_you") return { kind: "you", line };
    if (st.card === "waiting" || st.card === "stalled" || st.card === "finished") return { kind: "activity", word: st.card, since: null, line };
    return { kind: "activity", word: "parked", since: null, line };
  }
  const line = t.restWhy;
  // Its wait over or its answers saved: its Do resumes once a slot frees, queued in the column it resumes into (AFK-4932).
  if (st.resumes) return { kind: "activity", word: "queued", since: since(), line };
  // Waiting on you: its stored card, the sitting, or a chain that ends at a person's act, as on Activity.
  if (st.yours) return t.waitOn || t.restAt ? { kind: "you", line } : { kind: "activity", word: "parked", since: since(), line };
  if (st.column === "verifying" && t.waitOn?.kind === "verify") return { kind: "verify", round: t.waitOn.round, line };
  if (st.column === "landing" && t.waitOn?.kind === "landing") return { kind: "landing", repo: t.waitOn.repo, line };
  if (st.column === "proving") return { kind: "proving", landed: t.waitOn?.kind === "landing" ? t.waitOn.repo : null, until: t.waitOn ? null : t.restAt, line };
  if (t.restAt) return { kind: "resting", until: t.restAt, line };
  if (t.waitOn?.kind === "todo") return { kind: "waits_on", ref: t.waitOn.ref, line, ...(seen ? {} : { hidden: true as const }) };
  return { kind: "activity", word: "resting", since: since(), line };
}

/**
 * The row whose fold lists a todo (AFK-3814): one closed as done, where
 * `rowOf` places it with no placements, its epic's row else upkeep's; a
 * closed ask with no epic is no row's. Null for any other todo. Each fold's
 * count and the done todos its own GET sends (`plan/done`) are listed by it.
 */
function foldOf(t: PlanTodoRow): RowKey | null {
  if (t.state !== "closed" || t.outcome !== "done" || t.closedAt === null) return null;
  if (t.hold !== null && !t.epicId) return null;
  return rowOf({ ...t, milestoneAt: null }, {});
}

/**
 * The sessions on each parked Do, with nothing live on it, and when each last
 * wrote an event: what an unfolded row reads to say when its Do went quiet,
 * as Activity's card does (AFK-1509). Nothing is read where no Do is parked.
 */
async function parkedSessions(all: readonly ListedTodo[], live: Record<string, TodoSessionSummary>) {
  const parked = all.filter((t) => t.onActivityAt !== null && !live[t.ref]);
  const sessions = parked.length > 0 ? await listSessionsOnTodos(parked.map((t) => t.id)) : [];
  const lastEventAt = sessions.length > 0 ? await lastEventAtBySession(sessions.map((s) => s.id)) : {};
  return { lastEventAt, sessionsOf: (t: ListedTodo) => sessions.filter((s) => s.attachId === t.id) };
}

/** Whether a todo's Do is running now, rather than resting, by the live map. */
function workingIn(live: Record<string, TodoSessionSummary>): (t: ListedTodo) => boolean {
  return (t) => {
    const s = live[t.ref];
    return !!s && s.rest === null;
  };
}

/** Upkeep's fold lists only the last week's (AFK-3592). */
const UPKEEP_FOLD_MS = 7 * DAY;

/** Each fold's done todos, newest first: upkeep's only those of the 7 days to `now`. */
function foldsOf(todos: readonly PlanTodoRow[], now: number): Map<RowKey, PlanDone[]> {
  const folds = new Map<RowKey, PlanDone[]>();
  for (const t of todos) {
    const key = foldOf(t);
    if (key === null || (key === UPKEEP && Date.parse(t.closedAt!) < now - UPKEEP_FOLD_MS)) continue;
    folds.set(key, [...(folds.get(key) ?? []), { ref: t.ref, title: t.title, closedAt: t.closedAt! }]);
  }
  for (const done of folds.values()) done.sort((a, b) => (a.closedAt < b.closedAt ? 1 : a.closedAt > b.closedAt ? -1 : 0));
  return folds;
}

/** A wait's words in an unfolded row and a waiting row's sub-line. */
function waitWords(why: string): string {
  return why.startsWith("waits ") ? why : `waits on ${why}`;
}

/**
 * `pace`, dollars a day, draws the bars at a tried pace in place of the
 * product's own: the what-if P7's popover (AFK-1187) asks for. Its own is
 * the pace someone chose, else last week's rate.
 */
export async function readPlan(
  productId: string,
  at?: number,
  pace?: number,
  sight: Sight = EVERYTHING,
): Promise<WholePlanPayload | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  // At a tried pace, the kept schedule and the orders it came from, with only the product's own cell worked out
  // at that pace (AFK-5094); else the orders every nudge's read shares, so the cells' schedule is worked out once (AFK-1814).
  const tried = pace !== undefined && pace > 0 ? await keptTried(productId, pace) : null;
  const orders = tried ? tried.reading.orders : await sharedOrders();
  const now = at ?? orders.at;
  const order = orders.byProduct.get(productId);
  const averages = await projectionAverages(projectionReads, productId, now);
  // The product's own pace (AFK-1187): the one someone chose, else last week's rate.
  const own = orders.paces.get(productId);
  const perDay = pace !== undefined && pace > 0 ? pace : (own?.perDay ?? averages.lastWeekUsdPerDay);
  const nowIso = new Date(now).toISOString();
  if (!order) {
    return {
      product: { id: product.id, name: product.name, slug: product.slug },
      now: nowIso,
      perDay,
      cell: null,
      upkeep: {
        share: product.upkeepShare,
        todos: [],
        done: [],
        doneCount: 0,
        untilH: null,
        status: { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 },
      },
      incidents: [],
      rows: [],
      hold: null,
    };
  }

  const all = [...order.rows.flatMap((r) => r.todos), ...order.upkeep.ordered, ...order.upkeep.unordered];
  const epicIds = [...new Set(order.rows.flatMap((r) => (r.epicId ? [r.epicId] : [])))];
  const [epics, mine, live, names] = await Promise.all([
    epicsByIds(epicIds),
    todosOf(productId, now),
    liveTodoSessionsFor(all),
    listProductNames(),
  ]);
  // Every todo on the product, open and closed, by the row it is in now (AFK-1446): an open one by the item it
  // starts with, as `order.ts` reads it, a closed one by its epic, else upkeep (AFK-3591).
  const byRow = new Map<RowKey, PlanTodoRow[]>();
  for (const t of mine) {
    const key = order.rowOf.get(t.id) ?? rowOf({ ...t, milestoneAt: null }, {});
    // An ask joins only its epic's row; elsewhere it is no row's.
    if (t.hold !== null && !t.epicId) continue;
    byRow.set(key, [...(byRow.get(key) ?? []), t]);
  }
  const folds = foldsOf(mine, now);
  const productName = new Map(names.map((p) => [p.id, p.name]));
  const waitSeen = await waitsFor(all, sight);
  // Where each todo stands (AFK-2011), from the facts Activity reads, so a row says what its card says.
  const facts = await standingFactsFor(all, { live, orders, now });
  const standing = (t: ListedTodo) => standingOf(t, facts.get(t.id)!);
  const working = workingIn(live);

  const needsOf = (t: ListedTodo) => (orders.needs.get(t.id) ?? []).filter((n) => n.state === "open");
  // Where work waiting on another team's request stands with the team (AFK-14299).
  const teams = await planTeams(all, { needsOf, standing, facts, sight, now, live });
  // Work on a product the reader can't see is said, never named (AFK-1131).
  const seesNeed = (n: { productId: string }) => seesProduct(sight, n.productId);
  const needWords = (needs: { ref: string; productId: string }[]) => {
    const hidden = needs.filter((n) => !seesNeed(n)).length;
    return [...needs.filter(seesNeed).map((n) => n.ref), ...(hidden ? [hiddenLine(hidden)] : [])];
  };
  const why = (t: ListedTodo): string | null => {
    const st = standing(t);
    switch (st.kind) {
      case "activity":
        return working(t) ? "working" : "on Activity";
      case "waiting":
        if (st.on === "stopped") return stoppedWords(t);
        if (st.on === "iced") return "iced";
        if (st.on === "scheduled") return `waits until ${dayMonth(`${t.surfacesOn}T12:00:00`)}`;
        if (st.on === "awaiting") return t.awaits!.kind === "written" ? `waits until ${t.awaits!.condition}` : waitsOnWords(t.awaits!);
        return `needs ${needWords(needsOf(t)).join(", ")}`;
      case "checking":
        return "waits for the readiness check";
      // A hold is no row's work (AFK-1446), and a queued or unplaced todo waits for nothing.
      case "closed":
      case "held":
      case "queued":
      case "not_placed":
        return null;
    }
  };

  // Its cell's schedule (AFK-1445), at the tried pace where one is asked for; its cell's failure is thrown (AFK-8864).
  const read = tried ? tried.schedule : scheduleOf(await cellSchedules(orders, now), productId);
  if (!read) throw new Error(`no schedule for ${product.name}`);
  const projection = read.projection;
  const barOf = new Map(projection.rows.map((r) => [r.key, r]));

  // When each parked Do went quiet, as Activity's card says it (AFK-1509): only for cards with nothing live.
  const { sessionsOf, lastEventAt } = await parkedSessions(all, live);

  /**
   * Why an unfolded todo is where it is (AFK-1509), by `PlanTodoState`'s
   * precedence. A Do on it reads as its Activity card does: working, needs
   * you, resting on the clock or on another todo, else the card's word.
   */
  const stateOf = (todo: ListedTodo): PlanTodoState => {
    // A wait on another product's work, and the why that names it, as the reader may see them (AFK-1455).
    const t = waitSeen(todo);
    const st = standing(todo);
    switch (st.kind) {
      case "closed":
        return { kind: "none" };
      case "activity":
        return activityRowState(t, t === todo, st, live[t.ref] ?? null, () => quietSince(t, sessionsOf(t), lastEventAt));
      case "held":
        return { kind: "you", line: null };
      case "waiting":
        switch (st.on) {
          case "stopped":
            return { kind: "stopped", words: stoppedWords(t) };
          case "iced":
            return { kind: "iced" };
          case "scheduled":
            return { kind: "until", words: `until ${dayMonth(`${t.surfacesOn}T12:00:00`)}`, at: t.surfacesOn };
          case "awaiting": {
            const said = waitsOnWords(t.awaits!);
            return { kind: "until", words: t.awaits!.kind === "written" ? `until ${said}` : `on ${said.charAt(0).toLowerCase()}${said.slice(1)}`, at: null };
          }
          case "needs": {
            const needs = needsOf(t);
            const seen = needs.filter(seesNeed).map((n) => n.ref);
            return { kind: "needs", refs: seen.slice(0, 2), more: needs.length - Math.min(seen.length, 2) };
          }
        }
        break;
      case "checking":
        // The sweep starts it only once checked (AFK-1421), so the schedule gives it no start (AFK-1563).
        return { kind: "checking" };
      case "queued": {
        const p = projection.todos[t.ref];
        if (p && !p.underWay && perDay > 0) return { kind: "queued", startsAt: p.startsAt };
        return { kind: "none" };
      }
      case "not_placed":
        return { kind: "none" };
    }
  };

  /**
   * An unfolded todo's own bar (AFK-1509): its stretches from the schedule,
   * and its wait mark as its row's are placed — on its day, or under Later.
   * A held or iced row's todos draw none.
   */
  const todoBar = (t: ListedTodo, state: PlanTodoState, waits: ReadonlyMap<string, string | null> | null): PlanTodoBar => {
    const p = perDay > 0 ? projection.todos[t.ref] : undefined;
    const waited = waits
      ? waits.has(t.ref)
        ? { until: waits.get(t.ref) ?? null }
        : undefined
      : state.kind === "until" || state.kind === "needs"
        ? { until: state.kind === "until" ? state.at : null }
        : undefined;
    return {
      spans: p ? drawn(p.spans, p.startH, p.endH) : [],
      startH: p?.startH ?? null,
      endH: p?.endH ?? null,
      underWay: !!p?.underWay || t.onActivityAt !== null || !!live[t.ref],
      running: state.kind === "working",
      ...(waited ? { wait: waited } : {}),
    };
  };
  // Its mark on an unfolded row (AFK-3592): a kind's, else an ask's or a trust todo's own, else a milestone's Flag.
  const marksOf = (t: ListedTodo): Pick<PlanTodo, "kind" | "size" | "hold" | "milestone" | "clickOp"> => ({
    kind: t.hold ? null : t.kind,
    size: t.hold ? null : t.size,
    ...(t.hold ? { hold: t.hold } : {}),
    ...(t.hold === "ask" && t.clickOp ? { clickOp: true as const } : {}),
    ...(isMilestone(t) ? { milestone: true as const } : {}),
  });
  const todoOf = (t: ListedTodo, waits: ReadonlyMap<string, string | null> | null, charted: boolean): PlanTodo => {
    // Its words say where a request it waits on stands (AFK-14299); its bar keeps the mark its own state draws.
    const own = stateOf(t);
    return { ref: t.ref, title: t.title, ...marksOf(t), state: teams.state(t) ?? own, bar: charted ? todoBar(t, own, waits) : null };
  };
  // An epic's asks, shown in its row and never in the order (AFK-1446): yours, since they reached your Inbox.
  const asksOf = (epicId: string | null): PlanTodo[] =>
    epicId
      ? (byRow.get(`epic:${epicId}`) ?? [])
          .filter((t) => t.state === "open" && t.hold !== null)
          .map((t) => ({ ref: t.ref, title: t.title, kind: null, size: null, hold: t.hold!, ...(t.hold === "ask" && t.clickOp ? { clickOp: true as const } : {}), state: { kind: "you", since: t.heldSince ?? nowIso }, bar: null }))
      : [];

  // Where the schedule starts each todo, then its place in the start sequence: how a Waiting row's lead is ordered (AFK-4029).
  const seqAt = new Map(order.sequence.map((t, i) => [t.id, i] as const));
  const soonest = (a: ListedTodo, b: ListedTodo) =>
    (projection.todos[a.ref]?.startH ?? Infinity) - (projection.todos[b.ref]?.startH ?? Infinity) ||
    (seqAt.get(a.id) ?? Infinity) - (seqAt.get(b.id) ?? Infinity) ||
    a.ref.localeCompare(b.ref);
  /**
   * What a Waiting row leads with (AFK-4029): the open todos outside it that
   * its own need, soonest first, else the todo of it that would start first,
   * proofs last.
   */
  const leadOf = (open: readonly ListedTodo[], todos: readonly PlanTodo[]): PlanLead | null => {
    const ids = new Set(open.map((t) => t.id));
    const outside = new Map<string, ListedTodo>();
    for (const t of open) for (const n of needsOf(t)) if (!ids.has(n.id)) outside.set(n.id, n);
    if (outside.size > 0) {
      const seen = [...outside.values()].sort(soonest).filter(seesNeed);
      return { kind: "needs", ref: seen[0]?.ref ?? null, more: outside.size - (seen.length > 0 ? 1 : 0) };
    }
    const listed = new Map(todos.map((x, i) => [x.ref, i] as const));
    const first = [...open].sort(
      (a, b) =>
        Number(a.kind === "proof") - Number(b.kind === "proof") ||
        (projection.todos[a.ref]?.startH ?? Infinity) - (projection.todos[b.ref]?.startH ?? Infinity) ||
        (listed.get(a.ref) ?? Infinity) - (listed.get(b.ref) ?? Infinity),
    )[0];
    const todo = first && todos.find((x) => x.ref === first.ref);
    return todo ? { kind: "state", todo } : null;
  };

  // An epic's pill as a row or an incident wears it, or null where the reader can't see its product.
  const pillOf = (epicId: string | null): PlanEpic | null => {
    const epic = epicId ? epics.get(epicId) : undefined;
    if (!epic || !seesProduct(sight, epic.productId)) return null;
    return {
      ref: epic.ref,
      title: epic.title,
      label: epic.label,
      colour: epic.colour,
      href: epicHref(epic.ref),
      homeName: epic.productId !== productId ? (productName.get(epic.productId) ?? null) : null,
    };
  };

  // The Incidents band (AFK-4027): every open incident, oldest mark first, and in no item while marked.
  const marked = all
    .filter((t) => t.state === "open" && t.incidentAt !== null)
    .sort((a, b) => a.incidentAt!.localeCompare(b.incidentAt!) || a.createdAt.localeCompare(b.createdAt));
  // Why the sweep passed each over (AFK-3995), read only while one waits off Activity.
  const stamps = await incidentWaitsOf(marked.filter((t) => t.onActivityAt === null).map((t) => t.id));
  const incidents: PlanIncident[] = marked.map((t) => {
    const state = teams.state(t) ?? stateOf(t);
    const stamp = stamps.get(t.id);
    // Off Activity, the stamp's words; its Do resting, or nothing stamped yet, the unfolded row's.
    // Its needs named only where the reader sees their product (AFK-14634).
    const words = stamp && t.onActivityAt === null ? opening(incidentWaitFor(stamp, orders.needs.get(t.id) ?? [], (id) => seesProduct(sight, id)).line) : todoStateWords(state, nowIso);
    return {
      ref: t.ref,
      title: t.title,
      line: t.incident!,
      markedAt: t.incidentAt!,
      epic: pillOf(t.epicId),
      stands: working(t) ? { kind: "working", since: t.onActivityAt } : { kind: "waiting", words: words || "Waiting to start" },
      bar: todoBar(t, state, null),
    };
  });
  const unmarked = (todos: readonly ListedTodo[]) => todos.filter((t) => t.incidentAt === null);

  // An item whose open work is all incidents, with no ask of its own, waits off the page until one is unmarked or closes.
  const allMarked = (r: (typeof order.rows)[number]) =>
    r.todos.length > 0 && r.todos.every((t) => t.incidentAt !== null) && asksOf(r.epicId).length === 0;
  const waiting = waitingForWork(product.rolesOn, orders.heldWork);
  const rows: WholePlanPayload["rows"] = order.rows.filter((r) => !allMarked(r) && !waiting(r)).map((whole) => {
    // An incident is drawn in the band alone while it is marked (AFK-4027).
    const r = { ...whole, todos: unmarked(whole.todos) };
    // The row as the reader may see it, from the one decider (`rowFor`, AFK-3785): one named by work
    // they can't see goes by an opaque key, which a press hands back, and says only what kind of row it is.
    const named = rowFor({ key: r.key, name: "", ...ownerElsewhere(rowOwner(r, { epics }), productId) }, sight);
    const epicHidden = named.key !== r.key;
    const epic = epicHidden || !r.epicId ? undefined : epics.get(r.epicId);
    const ownTodo = r.todoId ? r.todos.find((t) => t.id === r.todoId) : undefined;
    const journey = r.journeyId ? orders.journeys.get(r.journeyId) : undefined;
    let title: string;
    let ref: string | null;
    // A milestone's and a journey's row are named by it (AFK-3591), as an epic's is.
    switch (r.kind) {
      case "milestone":
        title = ownTodo?.title ?? rowName(r, orders);
        ref = ownTodo?.ref ?? null;
        break;
      case "epic":
        title = epicHidden ? named.name : (epic?.title ?? rowName(r, orders));
        ref = epic?.ref ?? null;
        break;
      case "journey":
        title = journey?.title ?? rowName(r, orders);
        ref = journey?.ref ?? null;
        break;
      case "todo":
        title = ownTodo?.title ?? rowName(r, orders);
        ref = ownTodo?.ref ?? null;
        break;
    }
    const p = barOf.get(r.key);
    const todos = orderTodos([
      ...r.todos.map((t) => todoOf(t, r.state === "placed" ? new Map((p?.waits ?? []).map((w) => [w.ref, w.until])) : null, r.state === "placed")),
      ...asksOf(r.epicId),
    ]);
    const needsYou = r.state === "iced" ? [] : todos.filter((t) => t.state.kind === "you").map((t) => t.ref);
    const mine = new Set(r.todos.map((t) => t.ref));
    // What each open todo waits on outside the row (AFK-3147), or null where it can move without it.
    const waitOf = (t: ListedTodo, x: PlanTodo): string | null => {
      if (order.waiting.has(t.id)) return waitWords(why(t) ?? t.ref);
      const st = x.state;
      if (st.kind === "resting" || st.kind === "proving" || (st.kind === "waits_on" && !mine.has(st.ref))) {
        const said = todoStateWords(st, nowIso);
        const words = `${said.charAt(0).toLowerCase()}${said.slice(1)}`;
        return st.kind === "waits_on" ? `${t.ref} ${words} ${st.ref}` : `${t.ref} ${words}`;
      }
      return null;
    };
    const stateByRef = new Map(todos.map((x) => [x.ref, x]));
    const waits = r.todos.map((t) => waitOf(t, stateByRef.get(t.ref)!));
    const allWait = r.state === "placed" && needsYou.length === 0 && r.todos.length > 0 && waits.every((w) => w !== null);
    const waitingNeeds = r.onlyWaiting ? needWords(r.todos.flatMap((t) => needsOf(t))) : [];
    return {
      key: named.key,
      kind: r.kind,
      state: r.state,
      title,
      epic: epic ? pillOf(epic.id) : null,
      ref,
      since: r.since,
      todos,
      done: folds.get(r.key) ?? [],
      doneCount: folds.get(r.key)?.length ?? 0,
      working: r.todos.some(working),
      // A placed row whose open work all waits outside it keeps its place and says what on (AFK-1316, AFK-3147).
      waitingOn: allWait
        ? waitingNeeds.length > 0
          ? [`waits on ${[...new Set(waitingNeeds)].join(", ")}`]
          : [...new Set(waits as string[])]
        : null,
      needsYou,
      movedBack: r.moved?.by === "product_manager" && r.moved.backWhy ? { why: r.moved.backWhy, at: r.moved.at } : null,
      status: r.counts,
      band: r.band,
      lead: r.band === "waiting" ? teams.lead(leadOf(r.todos, todos)) : null,
      bar: {
        segments: perDay > 0 ? (p?.segments ?? []) : [],
        beganBefore: p?.beganBefore ?? false,
        runningNow: r.todos.some(working),
        waits: p?.waits ?? [],
        ifPlacedLast: perDay > 0 ? (p?.ifPlacedLast ?? null) : null,
      },
    };
  });

  // What upkeep's share will start: a todo a placed row pulls starts on that row's turn instead (AFK-2245).
  const upkeepStarts = upkeepLane(order);
  const upkeepEnds = upkeepStarts.map((t) => projection.todos[t.ref]?.endH ?? 0);
  return {
    product: { id: product.id, name: product.name, slug: product.slug },
    now: nowIso,
    perDay,
    cell: read.cell,
    upkeep: {
      share: order.upkeep.share,
      todos: orderTodos(unmarked([...order.upkeep.ordered, ...order.upkeep.unordered]).map((t) => todoOf(t, null, true))),
      done: folds.get(UPKEEP) ?? [],
      doneCount: folds.get(UPKEEP)?.length ?? 0,
      untilH: perDay > 0 && upkeepEnds.length > 0 ? Math.max(...upkeepEnds) : null,
      status: order.upkeep.counts,
    },
    incidents,
    rows,
    hold: projection.poolHold,
  };
}

