import type { RoleScope } from "./domain/jobs";
import type { ListedTodo } from "./domain/todos";
import { byFiling } from "./filing-order";
import { isMet, startable } from "./needs";
import { isAwaiting } from "./awaits";
import { isScheduled } from "./scheduled";
import { notNow, waitingOf } from "./standing";
import type { RowKey, Placement, RowMover, OrderEpic } from "./domain/roadmap";
export type { RowKey, RowSpot, Placement, RowMover, RowMove, OrderEpic, OrderExploration, ScopedExploration } from "./domain/roadmap";

/**
 * The order (AFK-1184, P3 of epic AFK-1179's plan; ADR 0084, amended by
 * ADR 0105): each product's work, ordered by hand as Roadmap rows, from
 * which the order todos start in is derived. Pure and store-free: the store
 * keeps only what a person did (`roadmap_rows`, `todos.upkeep_position`,
 * `todos.stopped_at`), and every reading here is computed from it and from
 * the todos as they stand, so nothing derived can go stale.
 *
 * **A row is an item**, an outcome (AFK-3591, P1 of AFK-3553's plan):
 * - a milestone: every open todo in its needs closure on its product, the
 *   deepest need first and the milestone itself last (AFK-2903's walk);
 * - an epic: its members on this product, wherever the epic is homed, so
 *   another product's epic is a row on each product that holds part of it
 *   (AFK-1316);
 * - a journey: the open todos whose criteria, or their epic's, name it,
 *   but a milestone, whose Journey: line names the journeys it brings and
 *   which keeps its own row (AFK-12525);
 * - a todo a person made an item of its own, while it is placed or iced.
 *
 * **A todo starts with the highest placed item that holds it.** Held by
 * none placed, it waits under an item not placed yet (a milestone first,
 * then an epic, then a journey), in *Not placed yet*. Held by no item at
 * all, whoever filed it, it is **upkeep** (decided 9). Upkeep is no row and
 * has no place: it has a share of the line, and an order of its own that
 * only the todos someone put in it are in (`upkeep_position`).
 *
 * A person's ice is kept as AFK-2903 kept it: a todo whose own epic or own
 * item is iced is out of the order whatever else holds it, while an iced
 * milestone or journey only frees what it holds to the next item.
 *
 * **A row's state** is one of placed (in the hand order, its todos start
 * as their needs allow), held (*Not placed yet*: nothing in it starts), or
 * iced. An item holding no open todo has no row, and its position is kept,
 * so it comes back at that place once it holds work again (AFK-1316).
 */

/** What an item is. */
export type RowKind = "milestone" | "epic" | "journey" | "todo";

/**
 * Where Place on a pane (a person's) or `place_item` (an exploration's, on a
 * person's answer) puts an item (AFK-3594, P4 of AFK-3553's plan): at the
 * top of the Plan, just after another placed item, at the end, or into a
 * milestone (by its todo's id), which makes the item's open todos the
 * milestone's needs.
 */
export type ItemSpot = "top" | "end" | { after: RowKey } | { milestone: string };

/** One item Place's menu names (AFK-3594): an item to go after, or the item a press places. */
export interface PlaceMenuItem {
  key: RowKey;
  kind: RowKind;
  ref: string | null;
  title: string;
}

/** What Place's menu offers on a product (AFK-3594): the placed items, in order, and the open milestones. */
export interface PlaceMenu {
  /** The product, as the menu's heading names its Plan. */
  productName: string;
  /** The item the menu was opened for, where it is an epic or a milestone: the heading says which a press places. */
  item: PlaceMenuItem | null;
  items: PlaceMenuItem[];
  milestones: { id: string; ref: string; title: string }[];
}

/**
 * The item Place on a todo's pane acts on (settled with AFK-3553, 30 Oct
 * 2026): a milestone's own row, an epic member's epic, or else the todo as
 * an item of its own. An epic holds its members whatever else holds them,
 * so a row of a member's own would hold nothing.
 */
export function itemKeyOfTodo(todo: Pick<ListedTodo, "id" | "epicId" | "milestoneAt">): RowKey {
  if (isMilestone(todo)) return milestoneKey(todo.id);
  if (todo.epicId) return epicKey(todo.epicId);
  return todoKey(todo.id);
}

/** The one key upkeep's todos read as, though upkeep is no row. */
export const UPKEEP = "upkeep";

export type RowState = "placed" | "held" | "iced";

/** A journey, as a row is named by it. */
export interface OrderJourney {
  id: string;
  ref: string;
  title: string;
}

/** What a row is, keyed and named. */
export interface RowIdentity {
  key: RowKey;
  kind: RowKind;
  epicId: string | null;
  /** The milestone's own todo, or the one todo of a hand-made item. */
  todoId: string | null;
  /** The journey, for a journey's row. */
  journeyId: string | null;
}

/** What the order is read against, besides the todos. */
export interface RowWorld {
  epics: ReadonlyMap<string, OrderEpic>;
  /** This product's placements, by key. */
  placements: ReadonlyMap<RowKey, Placement>;
}

type RowTodo = Pick<ListedTodo, "id" | "epicId" | "milestoneAt">;

export function epicKey(epicId: string): RowKey {
  return `epic:${epicId}`;
}
export function milestoneKey(todoId: string): RowKey {
  return `milestone:${todoId}`;
}
export function journeyKey(journeyId: string): RowKey {
  return `journey:${journeyId}`;
}
export function todoKey(todoId: string): RowKey {
  return `todo:${todoId}`;
}

/** A key read back into what it names; null for one that names no item, such as a retired `exploration:` or `unrecorded` row. */
export function parseRowKey(key: RowKey): RowIdentity | null {
  const [kind, a] = key.split(":");
  if (!a) return null;
  const none = { epicId: null, todoId: null, journeyId: null };
  if (kind === "epic") return { key, kind, ...none, epicId: a };
  if (kind === "milestone") return { key, kind, ...none, todoId: a };
  if (kind === "journey") return { key, kind, ...none, journeyId: a };
  if (kind === "todo") return { key, kind, ...none, todoId: a };
  return null;
}

/**
 * Where the product manager is on, a milestone waiting for work stays off
 * Plan's page until work is put into it (AFK-12521): held, with no need at
 * all, met or not (`Orders.heldWork`). The order's rows keep it, for Place,
 * and a milestone's own page says it waits for work (AFK-13313).
 */
export function waitingForWork(rolesOn: readonly string[], heldWork: ReadonlySet<string>) {
  const on = rolesOn.includes("product_manager");
  return (r: Pick<OrderRow, "kind" | "state" | "todoId">) => on && r.kind === "milestone" && r.state === "held" && !!r.todoId && !heldWork.has(r.todoId);
}

/** Whether a todo is a milestone (AFK-2676): its order is its row's since AFK-3591. */
export function isMilestone(todo: Pick<ListedTodo, "milestoneAt">): boolean {
  return todo.milestoneAt !== null && todo.milestoneAt !== undefined;
}

/**
 * The item a todo is itself in, or `upkeep`: a milestone's own row, its
 * epic's, or its own while a person has placed or iced it. No journey and
 * no milestone's closure: `productOrder` reads those, and which item a todo
 * starts with. What a closed todo's spend and done are counted under where
 * nothing else says (`pace.ts`, the Roadmap's done fold). A milestone is no
 * epic's member (decided 2).
 */
export function rowOf(todo: RowTodo, world: { placements?: ReadonlyMap<RowKey, Placement> }): RowKey {
  if (isMilestone(todo)) return milestoneKey(todo.id);
  if (todo.epicId) return epicKey(todo.epicId);
  const own = world.placements?.get(todoKey(todo.id));
  if (own && (own.position !== null || own.icedAt)) return todoKey(todo.id);
  return UPKEEP;
}

/** An item's todos by status (decided 3): each open todo once, as the first of proof, running, ready and waiting that applies, an incident left out (AFK-4027). */
export interface RowCounts {
  /** Closed as done, by membership and closure, so a closed todo can count under two items. */
  done: number;
  /** Kind `proof`, whatever its state: work that only proves what has landed. */
  proof: number;
  /** Of `proof`, those on Activity: Plan's bar counts a proof by its state (AFK-6133), while the words keep proofs apart. */
  proofRunning: number;
  /** On Activity. */
  running: number;
  /** In the order, and able to start. */
  ready: number;
  /** Held by a need, a date, an await or a readiness check, or in no order yet. */
  waiting: number;
}

/**
 * Where a placed item with nothing running or ready falls (decided 5),
 * computed and never stored: `proving` where every open todo it holds is a
 * proof that needs nothing open outside it, `waiting` where anything else is
 * left, a proof's open need in another row included (AFK-8579). It keeps its position, and
 * its work starts from there once it can. Plan draws a `proving` item in its
 * band at the foot and a `waiting` one at its place (AFK-4029); Up next
 * leaves both out.
 */
export type RowBand = "proving" | "waiting";

/** A row with its todos, as the order reads it. */
export interface OrderRow extends RowIdentity {
  state: RowState;
  /** Its place in the hand order, from 1, while placed. */
  place: number | null;
  /** The open todos it holds: a milestone's deepest need first and itself last, any other item's oldest filed first. */
  todos: ListedTodo[];
  /** Its oldest open todo's filing: what its age in *Not placed yet* counts from. */
  since: string;
  /** Every open todo in it waits (decision 9): a placed epic then reads as waiting, and keeps its place. */
  onlyWaiting: boolean;
  /** Who last placed or unplaced it and when, with the product manager's why where it moved it back (AFK-1190). */
  moved: { by: RowMover; at: string; backWhy: string | null } | null;
  /** Its todos by status. */
  counts: RowCounts;
  /** Where a placed item falls with nothing running or ready; null while something is, and for an item not placed. */
  band: RowBand | null;
}

/** One product's order, everything derived. */
export interface ProductOrder {
  productId: string;
  /** Open incidents, oldest mark first: ahead of everything placed (AFK-1181). */
  incidents: ListedTodo[];
  /** Placed rows in the hand order, then held newest first, and iced. */
  rows: OrderRow[];
  upkeep: {
    /** Upkeep's own order: the todos someone put in it. */
    ordered: ListedTodo[];
    /** The rest of upkeep, which waits until someone orders it. */
    unordered: ListedTodo[];
    /** Its share of the line, in percent. */
    share: number;
    /** Its open todos by status, as a row's are (decided 3), `done` left at 0: Plan reads upkeep's done over the last 7 days, from the spend log. */
    counts: RowCounts;
  };
  /**
   * The order todos start in: incidents, then the placed rows' todos in row
   * order interleaved with upkeep's ordered ones at its share. Only todos
   * that could start but for their needs and the caps: a todo on Activity,
   * held by a stop, iced, scheduled or waiting is left out, and so is a hold.
   * The share's turns fall only between todos whose needs are met (AFK-1421):
   * one blocked on a need takes no turn, and is listed just ahead of the
   * next todo of its own lane, keeping its place.
   */
  sequence: ListedTodo[];
  /**
   * The todos in the sequence the sweep can't start yet (AFK-1421): held by
   * an unmet need, or awaiting their readiness check where the product checks
   * one. None takes a turn.
   */
  blocked: ReadonlySet<string>;
  /**
   * The todos in the order awaiting their readiness check where the product
   * checks one (AFK-1421), incidents left out: the sweep starts none of them
   * until it is recorded, so the Roadmap's schedule holds them out
   * (AFK-1563). Held work is checked only once placed, so is none of them.
   */
  unchecked: ReadonlySet<string>;
  /** Each open todo's row key: the item it starts with, or `upkeep`. */
  rowOf: ReadonlyMap<string, RowKey>;
  /** The todos in placed rows and in upkeep's order: what a need on them waits for in turn. */
  inOrder: ReadonlySet<string>;
  /** The open todos that wait (decision 9). */
  waiting: ReadonlySet<string>;
  /** When the row at the head of the sequence was placed: how products that tie are taken. */
  headPlacedAt: string | null;
  /**
   * Upkeep's todos the placed rows pull (AFK-2245): each holds back an open
   * todo of a placed row, which needs it directly or through other needs,
   * so it starts on that row's turn, in the Roadmap lane, just ahead of the
   * row's first todo in line. Each by the row that pulls it. It stays
   * upkeep's: `upkeep` still lists it, its upkeep place is kept, and it goes
   * back to that place once nothing placed is held by it.
   */
  pulled: ReadonlyMap<string, RowKey>;
}

/** What one product's order is read from. */
export interface OrderInput extends RowWorld {
  productId: string;
  /** The product's open todos, in any order: the order sorts them oldest filed first. */
  todos: ListedTodo[];
  /** Each open todo's unmet needs, by id, on any product. */
  needs?: ReadonlyMap<string, ListedTodo[]>;
  /** The journeys each open todo names, by todo id, as journey ids: in its criteria, or its epic's where it has none. Only journeys not retired. */
  journeysOf?: ReadonlyMap<string, readonly string[]>;
  /** Each item's done, by row key (`RowCounts.done`). */
  done?: ReadonlyMap<RowKey, number>;
  /** Upkeep's share in percent; 25 by default (decision 41). */
  upkeepShare?: number;
  /** Todos in other products' orders, which a need may name (`inOrder` of theirs). */
  inOrderElsewhere?: ReadonlySet<string>;
  /**
   * The Dos started today, oldest first, each by its lane (AFK-1325): what
   * upkeep's share is counted against, a person's Start included and
   * revivals and incidents not. Without it, neither lane has started
   * anything.
   */
  startedToday?: readonly ("roadmap" | "upkeep")[];
  /** Whether the product checks readiness before a Do starts (`checksReadiness`): an unchecked todo then takes no turn (AFK-1421). */
  checksReadiness?: boolean;
  /**
   * The open fixes holding the target each todo's delivery wait or await
   * names, by todo id (AFK-2246's `heldTargets`): the pull and a
   * milestone's closure walk them as they walk needs, so a fix a placed
   * todo waits on through its delivery starts on that item's turn.
   */
  heldFixes?: ReadonlyMap<string, readonly ListedTodo[]>;
}

export const DEFAULT_UPKEEP_SHARE = 25;

/** Whether nothing about this todo itself keeps it from being started by the sweep. */
export function inLine(todo: ListedTodo): boolean {
  // Its standing's rules 1 to 5 with no needs (`standing.ts`, AFK-2011): open, off Activity, and nothing holding it.
  return todo.state === "open" && todo.onActivityAt === null && waitingOf(todo, 0) === null;
}

/**
 * Interleave two lanes at a share of the starts (decision 7, 41; AFK-1325):
 * `share` percent of the picks come from `side`, every pick weighing one,
 * and a lane with nothing left lends the other its turn. The main lane goes
 * first. `taken` is what each lane has already started today, as
 * `startsTaken` counts it, so the share remembers the day; with none, at
 * 25%, three of the main lane then one of the side.
 */
export function interleave<T>(
  main: readonly T[],
  side: readonly T[],
  share: number,
  taken: { main: number; side: number } = { main: 0, side: 0 },
): T[] {
  const out: T[] = [];
  let m = 0;
  let s = 0;
  let mainTaken = taken.main;
  let sideTaken = taken.side;
  const part = Math.min(Math.max(share, 0), 100) / 100;
  while (m < main.length || s < side.length) {
    const sideTurn = sideTaken + 1 <= part * (mainTaken + sideTaken + 1) + 1e-9;
    if (s < side.length && (sideTurn || m >= main.length)) {
      sideTaken += 1;
      out.push(side[s++]);
    } else {
      mainTaken += 1;
      out.push(main[m++]);
    }
  }
  return out;
}

/**
 * `interleave` with the turns decided only among what can start (AFK-1421):
 * a todo `canStart` refuses takes no turn, and is listed just ahead of the
 * next todo of its own lane that can, or after everything where none
 * follows it. So a lane whose head is blocked still gets its share from the
 * work behind it, and the blocked todo keeps its place.
 */
export function interleaveStartable<T>(
  main: readonly T[],
  side: readonly T[],
  share: number,
  taken: { main: number; side: number } = { main: 0, side: 0 },
  canStart: (item: T) => boolean = () => true,
): T[] {
  const lanes = [main, side];
  const at = new Map<T, { i: number; at: number }>();
  lanes.forEach((lane, i) => lane.forEach((t, j) => at.set(t, { i, at: j })));
  const next = [0, 0];
  const out: T[] = [];
  const upTo = (i: number, until: number) => {
    for (; next[i] < until; next[i]++) out.push(lanes[i][next[i]]);
  };
  for (const t of interleave(main.filter(canStart), side.filter(canStart), share, taken)) {
    const { i, at: j } = at.get(t)!;
    upTo(i, j);
    out.push(t);
    next[i] = j + 1;
  }
  upTo(0, main.length);
  upTo(1, side.length);
  return out;
}

/**
 * Each lane's starts today, as the share reads them (AFK-1325): counted in
 * the order they were made, with any loan forgiven as it is made, so a
 * turn lent is never paid back (settled with AFK-1322). What the side is
 * owed, its share of the whole less what it had, is held between nothing
 * and its next start being due: once it is a whole start behind, it is
 * owed only that one, and once it is ahead, the main lane owes it nothing
 * back. After a run of main starts while the side had nothing, the side
 * gets one start and then its share; after a run of side starts, the main
 * lane goes on in its own rhythm. While both lanes have work neither bound
 * is reached, so the day's counts stand.
 */
export function startsTaken(starts: readonly ("roadmap" | "upkeep")[], share: number): { main: number; side: number } {
  const part = Math.min(Math.max(share, 0), 100) / 100;
  let main = 0;
  let side = 0;
  for (const lane of starts) {
    if (lane === "upkeep") side += 1;
    else main += 1;
    const owed = part * (main + side) - side;
    // A whole start behind: due now, and no more. The side's next start leaves it owed nothing.
    if (owed >= 1 - 1e-9 && part > 0) main = (side + 1 - part) / part - side;
    // Ahead of its share: the main lane owes it nothing back.
    else if (owed < -1e-9 && part < 1) side = (part * main) / (1 - part);
  }
  return { main, side };
}

/**
 * Which open todos wait (decision 9, settled with AFK-1123): a wait of its
 * own, a day not yet come, a need on a hold, a need outside every placed
 * row and upkeep's order, or needs only on todos that themselves wait. On
 * Activity is never waiting: it is under way.
 */
export function waitingTodos(
  todos: readonly ListedTodo[],
  needs: ReadonlyMap<string, ListedTodo[]>,
  inOrder: ReadonlySet<string>,
): Set<string> {
  const waiting = new Set<string>();
  const unmet = (t: ListedTodo) => (needs.get(t.id) ?? []).filter((n) => !isMet(n));
  for (const t of todos) {
    if (t.onActivityAt !== null) continue;
    if (isAwaiting(t) || isScheduled(t)) waiting.add(t.id);
    else if (unmet(t).some((n) => n.state === "open" && (n.hold !== null || (n.onActivityAt === null && !inOrder.has(n.id))))) {
      waiting.add(t.id);
    }
  }
  // Held only by what waits is waiting too, to a fixpoint.
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of todos) {
      if (waiting.has(t.id) || t.onActivityAt !== null) continue;
      const open = unmet(t).filter((n) => n.state === "open");
      if (open.length > 0 && open.every((n) => waiting.has(n.id))) {
        waiting.add(t.id);
        changed = true;
      }
    }
  }
  return waiting;
}

/** A placement's last move, as a row says it. */
function movedOf(p: Placement | undefined): OrderRow["moved"] {
  if (!p?.movedBy || !p.movedAt) return null;
  return { by: p.movedBy, at: p.movedAt, backWhy: p.movedBackWhy ?? null };
}

/**
 * The upkeep todos placed work waits on (AFK-2245, B1 of AFK-2237's plan):
 * the walk starts from every open todo of a placed row, on Activity or
 * awaiting included (the parked work a blocker most often holds), but not
 * one a person stopped, nor one scheduled or iced, which isn't work yet. It
 * follows unmet open needs on this product to any depth, through any row,
 * and each upkeep todo it reaches is pulled by the first placed row, in
 * the hand order, that it holds, unless it is iced or scheduled itself, so
 * what needs it still reads as waiting (AFK-3591). A fix holding the target a todo's
 * delivery wait names (`heldFixes`, AFK-2246) is walked as one of its needs.
 * Returns the pulled ones by row, in the order the walk met them, deepest
 * need first.
 */
export function pulledByRows(
  placedRows: readonly { key: RowKey; todos: readonly ListedTodo[] }[],
  needs: ReadonlyMap<string, readonly ListedTodo[]>,
  rowOfTodo: ReadonlyMap<string, RowKey>,
  openById: ReadonlyMap<string, ListedTodo>,
  heldFixes: ReadonlyMap<string, readonly ListedTodo[]> = new Map(),
): Map<RowKey, ListedTodo[]> {
  const out = new Map<RowKey, ListedTodo[]>();
  const pulled = new Set<string>();
  const seen = new Set<string>();
  const walk = (t: ListedTodo, into: ListedTodo[]) => {
    for (const n of [...(needs.get(t.id) ?? []), ...(heldFixes.get(t.id) ?? [])]) {
      // Only an open todo on this product: no product's order reaches into another's.
      const need = openById.get(n.id);
      if (!need || isMet(n) || seen.has(n.id)) continue;
      seen.add(n.id);
      walk(need, into);
      // Iced or scheduled, it isn't work yet: pulled, it would read as in the order, and what needs it never as waiting.
      const later = waitingOf(need, 0);
      if (later === "iced" || later === "scheduled") continue;
      if (rowOfTodo.get(n.id) === UPKEEP && !pulled.has(n.id)) {
        pulled.add(n.id);
        into.push(need);
      }
    }
  };
  for (const r of placedRows) {
    const into: ListedTodo[] = [];
    for (const t of r.todos) {
      if (notNow(t)) continue;
      walk(t, into);
    }
    if (into.length > 0) out.set(r.key, into);
  }
  return out;
}

/**
 * Each open milestone's needs closure (AFK-2903's walk, AFK-3591): unmet open
 * needs on this product to any depth, through any item, with `heldFixes`
 * walked as needs, each todo it reaches deepest need first and the
 * milestone itself last. `leftOut` is what a person put out of the order
 * (iced, stopped, scheduled, or in its own iced item): it is never taken
 * nor walked through, so a milestone left out holds nothing. An incident is
 * walked through but not taken, since it goes first anyway. A need two
 * milestones share is in both closures: which it starts with is the
 * order's call, by their places.
 */
export function milestoneClosures(
  milestones: readonly ListedTodo[],
  needs: ReadonlyMap<string, readonly ListedTodo[]>,
  openById: ReadonlyMap<string, ListedTodo>,
  leftOut: (t: ListedTodo) => boolean,
  heldFixes: ReadonlyMap<string, readonly ListedTodo[]> = new Map(),
): Map<string, ListedTodo[]> {
  const out = new Map<string, ListedTodo[]>();
  for (const m of milestones) {
    if (leftOut(m)) continue;
    const seen = new Set<string>([m.id]);
    const into: ListedTodo[] = [];
    const walk = (t: ListedTodo) => {
      for (const n of [...(needs.get(t.id) ?? []), ...(heldFixes.get(t.id) ?? [])]) {
        // Only an open todo on this product: no product's order reaches into another's.
        const need = openById.get(n.id);
        if (!need || isMet(n) || seen.has(n.id) || leftOut(need)) continue;
        seen.add(n.id);
        walk(need);
        if (need.incidentAt === null) into.push(need);
      }
    };
    walk(m);
    if (m.incidentAt === null) into.push(m);
    out.set(m.id, into);
  }
  return out;
}

/** Which item a todo starts with when no placed item holds it: a milestone's, then an epic's, then a journey's. */
const HELD_FIRST: Record<RowKind, number> = { milestone: 0, epic: 1, journey: 2, todo: 3 };

/** One product's order. */
export function productOrder(input: OrderInput): ProductOrder {
  const open = input.todos.filter((t) => t.state === "open" && t.hold === null).sort(byFiling);
  const openById = new Map(open.map((t) => [t.id, t]));
  const needs = input.needs ?? new Map<string, ListedTodo[]>();
  const stateOf = (key: RowKey): RowState => {
    const p = input.placements.get(key);
    if (p?.icedAt) return "iced";
    if (p?.position !== null && p?.position !== undefined) return "placed";
    return "held";
  };
  const position = (key: RowKey) => input.placements.get(key)?.position ?? 0;

  // The item each todo is itself in: what a person's ice on it takes out of the order.
  const ownOf = new Map(open.map((t) => [t.id, rowOf(t, input)] as const));
  const ownIced = (t: ListedTodo) => {
    const own = ownOf.get(t.id)!;
    return own !== UPKEEP && stateOf(own) === "iced";
  };
  const leftOut = (t: ListedTodo) => notNow(t) || ownIced(t);
  const closures = milestoneClosures(
    open.filter(isMilestone),
    needs,
    openById,
    leftOut,
    input.heldFixes,
  );
  // Every item holding each todo, with a milestone's place in its closure.
  const holders = new Map<string, RowKey[]>();
  const hold = (id: string, key: RowKey) => holders.set(id, [...(holders.get(id) ?? []), key]);
  const closureAt = new Map<string, number>();
  for (const [mid, todos] of closures) {
    const key = milestoneKey(mid);
    todos.forEach((t, i) => {
      hold(t.id, key);
      closureAt.set(`${key} ${t.id}`, i);
    });
  }
  for (const t of open) {
    const own = ownOf.get(t.id)!;
    if (own !== UPKEEP && !isMilestone(t)) hold(t.id, own);
    // A milestone names its journeys on its Journey: line, which keeps it in its own row (AFK-12525):
    // held by a placed journey's row, a waiting milestone would start its final act on nothing built.
    for (const j of isMilestone(t) ? [] : (input.journeysOf?.get(t.id) ?? [])) hold(t.id, journeyKey(j));
  }

  const rowOfTodo = new Map<string, RowKey>();
  const grouped = new Map<RowKey, ListedTodo[]>();
  const upkeep: ListedTodo[] = [];
  for (const t of open) {
    const own = ownOf.get(t.id)!;
    let key: RowKey;
    if (ownIced(t)) key = own;
    else {
      // An iced milestone or journey holds nothing: what it would hold goes to the next item.
      const live = (holders.get(t.id) ?? []).filter((k) => stateOf(k) !== "iced");
      const placed = live.filter((k) => stateOf(k) === "placed").sort((a, b) => position(a) - position(b) || a.localeCompare(b));
      const held = live.filter((k) => stateOf(k) === "held").sort((a, b) => HELD_FIRST[parseRowKey(a)!.kind] - HELD_FIRST[parseRowKey(b)!.kind] || a.localeCompare(b));
      // A milestone left out of the order still sits under its own row, as an iced todo sits in its epic's.
      key = placed[0] ?? held[0] ?? (isMilestone(t) ? own : UPKEEP);
    }
    rowOfTodo.set(t.id, key);
    if (key === UPKEEP) upkeep.push(t);
    else grouped.set(key, [...(grouped.get(key) ?? []), t]);
  }
  // A milestone's todos start in its walk's order, deepest need first and itself last.
  for (const [key, todos] of grouped) {
    if (!key.startsWith("milestone:")) continue;
    const at = (t: ListedTodo) => closureAt.get(`${key} ${t.id}`) ?? Infinity;
    todos.sort((a, b) => at(a) - at(b) || byFiling(a, b));
  }

  const placedIds = new Set<string>();
  for (const [key, todos] of grouped) if (stateOf(key) === "placed") todos.forEach((t) => placedIds.add(t.id));
  const ordered = upkeep.filter((t) => t.upkeepPosition !== null).sort((a, b) => a.upkeepPosition! - b.upkeepPosition! || byFiling(a, b));
  const placedKeys = [...grouped.keys()].filter((key) => stateOf(key) === "placed").sort((a, b) => position(a) - position(b) || a.localeCompare(b));
  // What placed work waits on in upkeep starts on that work's turn (AFK-2245).
  const pulledInto = pulledByRows(
    placedKeys.map((key) => ({ key, todos: grouped.get(key)! })),
    needs,
    rowOfTodo,
    openById,
    input.heldFixes,
  );
  const pulled = new Map([...pulledInto].flatMap(([key, todos]) => todos.map((t) => [t.id, key] as const)));
  // An incident goes first wherever its row is (AFK-1181), so a need on one is as good as placed.
  const incidentIds = new Set(open.filter((t) => t.incidentAt !== null).map((t) => t.id));
  // A pulled todo is in the order by its pull, so a need brought along gives it no upkeep place (AFK-2245).
  const own = new Set([...placedIds, ...ordered.map((t) => t.id), ...pulled.keys(), ...incidentIds]);
  const inOrder = new Set([...own, ...(input.inOrderElsewhere ?? [])]);
  const waiting = waitingTodos(open, needs, inOrder);
  // Only work the sweep could start takes a turn (AFK-1421): a blocked todo
  // ahead of upkeep's turn would otherwise hand that turn to upkeep each start.
  // An incident starts unchecked (AFK-1181), so its check never blocks it.
  const unchecked = (t: ListedTodo) => !!input.checksReadiness && t.incidentAt === null && t.readinessCheckedAt === null;
  const blocked = new Set(open.filter((t) => !startable(t, needs.get(t.id) ?? []) || unchecked(t)).map((t) => t.id));
  const ready = (t: ListedTodo) => own.has(t.id) && inLine(t) && !blocked.has(t.id) && !waiting.has(t.id);

  // Each open todo once, as the first of proof, running, ready and waiting that applies (decided 3).
  // An incident counts in no item while it is marked: Plan shows it in its Incidents band alone (AFK-4027).
  const countsOf = (todos: readonly ListedTodo[], done: number): RowCounts => {
    const counts: RowCounts = { done, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 };
    for (const t of todos) {
      if (t.incidentAt !== null) continue;
      if (t.kind === "proof") {
        counts.proof += 1;
        if (t.onActivityAt !== null) counts.proofRunning += 1;
      } else if (t.onActivityAt !== null) counts.running += 1;
      else if (ready(t)) counts.ready += 1;
      else counts.waiting += 1;
    }
    return counts;
  };
  const rows: OrderRow[] = [...grouped].map(([key, todos]) => {
    const id = parseRowKey(key)!;
    const state = stateOf(key);
    const counts = countsOf(todos, input.done?.get(key) ?? 0);
    // The band reads states, whatever the kind: a proof under way keeps its item in the list.
    const moving = todos.some((t) => t.onActivityAt !== null || ready(t));
    // A proof that needs open work outside its row is waiting on that work, not proving (AFK-8579).
    const ids = new Set(todos.map((t) => t.id));
    const proving = todos.every((t) => t.kind === "proof" && (needs.get(t.id) ?? []).every((n) => n.state !== "open" || ids.has(n.id)));
    return {
      ...id,
      state,
      place: null,
      todos,
      since: todos.reduce((a, t) => (t.createdAt < a ? t.createdAt : a), todos[0].createdAt),
      onlyWaiting: todos.every((t) => waiting.has(t.id)),
      moved: movedOf(input.placements.get(key)),
      counts,
      band: state !== "placed" || moving ? null : proving ? "proving" : "waiting",
    };
  });
  const rank: Record<RowState, number> = { placed: 0, held: 1, iced: 2 };
  rows.sort(
    (a, b) =>
      rank[a.state] - rank[b.state] ||
      (a.state === "placed" ? position(a.key) - position(b.key) : 0) ||
      // Held: newest first, as the Roadmap's Not placed yet lists them.
      (a.state === "held" ? b.since.localeCompare(a.since) : a.since.localeCompare(b.since)) ||
      a.key.localeCompare(b.key),
  );
  let n = 0;
  for (const r of rows) if (r.state === "placed") r.place = ++n;

  const incidents = open
    .filter((t) => t.incidentAt !== null && inLine(t))
    .sort((a, b) => a.incidentAt!.localeCompare(b.incidentAt!) || byFiling(a, b));
  const lane = (todos: ListedTodo[]) => todos.filter((t) => t.incidentAt === null && inLine(t));
  // Each placed row's pulled todos go just ahead of its first todo in line,
  // or where its place falls when it has none (AFK-2245), and leave upkeep's lane.
  const roadmap = lane(rows.filter((r) => r.state === "placed").flatMap((r) => [...(pulledInto.get(r.key) ?? []), ...r.todos]));
  const share = input.upkeepShare ?? DEFAULT_UPKEEP_SHARE;
  // What each lane started today is its share already taken (AFK-1325).
  const taken = startsTaken(input.startedToday ?? [], share);
  const sequence = [
    ...incidents,
    ...interleaveStartable(roadmap, lane(ordered.filter((t) => !pulled.has(t.id))), share, taken, (t) => !blocked.has(t.id)),
  ];
  const head = sequence.find((t) => t.incidentAt === null);
  const inSequence = new Set(sequence.map((t) => t.id));
  const headKey = head ? (pulled.get(head.id) ?? rowOfTodo.get(head.id)) : undefined;
  return {
    productId: input.productId,
    incidents,
    rows,
    upkeep: { ordered, unordered: upkeep.filter((t) => t.upkeepPosition === null), share, counts: countsOf(upkeep, 0) },
    sequence,
    blocked: new Set([...blocked].filter((id) => inSequence.has(id))),
    unchecked: new Set(open.filter((t) => own.has(t.id) && unchecked(t)).map((t) => t.id)),
    rowOf: rowOfTodo,
    inOrder: own,
    waiting,
    headPlacedAt: headKey && headKey !== UPKEEP ? (input.placements.get(headKey)?.placedAt ?? null) : null,
    pulled,
  };
}

/** A row's todos with the upkeep todos it pulls just ahead of them (AFK-2245): the row as it starts. */
export function rowWithPulled(order: Pick<ProductOrder, "pulled" | "upkeep">, row: Pick<OrderRow, "key" | "todos">): ListedTodo[] {
  const pulled = [...order.upkeep.ordered, ...order.upkeep.unordered].filter((t) => order.pulled.get(t.id) === row.key);
  if (pulled.length === 0) return row.todos;
  // In the order the pull met them, deepest need first.
  const at = [...order.pulled.keys()];
  return [...pulled.sort((a, b) => at.indexOf(a.id) - at.indexOf(b.id)), ...row.todos];
}

/**
 * The lane a start in `order` takes its turn in (AFK-2245), as
 * `laneAtStart` records it: upkeep's for an upkeep todo nothing pulls, else
 * the Roadmap's, which a placed row's pull takes its turns in. Null where
 * the todo is in no row.
 */
export function startLane(order: Pick<ProductOrder, "rowOf" | "pulled"> | undefined, todo: Pick<ListedTodo, "id">): "roadmap" | "upkeep" | null {
  const key = order?.rowOf.get(todo.id);
  if (!order || !key) return null;
  return key === UPKEEP && !order.pulled.has(todo.id) ? "upkeep" : "roadmap";
}

/** Upkeep's order less what the placed rows pull (AFK-2245): what upkeep's share will start. */
export function upkeepLane(order: Pick<ProductOrder, "pulled" | "upkeep">): ListedTodo[] {
  return order.upkeep.ordered.filter((t) => !order.pulled.has(t.id));
}

/**
 * How products are taken against each other in money (AFK-1187, item 25):
 * each product's client and that client's spend today on its Claude account
 * for its weight, and each product's spend today for its pace. Lower goes
 * first; a weight of 0 reads as no room of its own.
 */
export interface MoneyShares {
  /** Each client's spend today on its account divided by its weight there. */
  clientScore: ReadonlyMap<string, number>;
  /** Each product's client. */
  clientOf: ReadonlyMap<string, string>;
  /** Each product's spend today divided by its pace, or by the rate its projection uses. */
  productScore: ReadonlyMap<string, number>;
}

/**
 * The sweep's one list across products: every product's incidents first,
 * oldest mark first, then each product's sequence taken in turn. Since
 * AFK-1187 the turns are taken in money: the product whose client has spent
 * least today on its account for its weight goes first, and within a
 * client the one that has spent least for its pace. Then, as before, the
 * one with the fewest Dos live, the one whose head row was placed first,
 * and the one whose head was filed first. No product's order reaches into
 * another's (decision 10, ADR 0012): this only shares the line out.
 */
export function acrossProducts(
  orders: readonly ProductOrder[],
  liveByProduct: ReadonlyMap<string, number> = new Map(),
  money?: MoneyShares,
): ListedTodo[] {
  const incidents = orders
    .flatMap((o) => o.incidents)
    .sort((a, b) => a.incidentAt!.localeCompare(b.incidentAt!) || byFiling(a, b));
  const clientScore = (id: string) => {
    const client = money?.clientOf.get(id);
    return client === undefined ? 0 : (money?.clientScore.get(client) ?? 0);
  };
  const queues = orders
    .map((o) => ({
      id: o.productId,
      rest: o.sequence.slice(o.incidents.length),
      client: clientScore(o.productId),
      own: money?.productScore.get(o.productId) ?? 0,
      live: liveByProduct.get(o.productId) ?? 0,
      at: o.headPlacedAt ?? "~",
    }))
    .filter((q) => q.rest.length > 0)
    // Placings in one millisecond tie: the heads' own order breaks it, so
    // the list never falls to product ids, which are random.
    .sort(
      (a, b) =>
        cmp(a.client, b.client) || cmp(a.own, b.own) || a.live - b.live || a.at.localeCompare(b.at) || byFiling(a.rest[0], b.rest[0]) || a.id.localeCompare(b.id),
    );
  const out = [...incidents];
  for (let i = 0; queues.some((q) => i < q.rest.length); i++) {
    for (const q of queues) if (i < q.rest.length) out.push(q.rest[i]);
  }
  return out;
}

/** Ascending, Infinity last and equal to itself. */
function cmp(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Where what names a row is (AFK-2033): the product of the epic it is named
 * by, or of the milestone's own todo, which is always the order's own
 * product, since `milestoneClosures` walks only the open todos on it. A
 * reader who can't see it is told only what kind of row it is (`rowFor` in
 * `ref-sight.ts`). Null for a row named by nothing elsewhere: a journey's,
 * which is its own product's, one filed by hand, which names its own todo,
 * and upkeep's.
 */
export function rowOwner(
  row: Pick<RowIdentity, "kind" | "epicId" | "todoId">,
  world: { epics: ReadonlyMap<string, Pick<OrderEpic, "productId">>; todos?: ReadonlyMap<string, Pick<ListedTodo, "productId">> },
): RoleScope | null {
  switch (row.kind) {
    case "epic": {
      const epic = row.epicId ? world.epics.get(row.epicId) : undefined;
      return epic ? { kind: "product", id: epic.productId } : null;
    }
    case "milestone": {
      const m = row.todoId ? world.todos?.get(row.todoId) : undefined;
      return m ? { kind: "product", id: m.productId } : null;
    }
    case "journey":
    case "todo":
      return null;
  }
}

/** A row's owner, where it is not this product: what a placing carries for its cut (AFK-2033). */
export function ownerElsewhere(owner: RoleScope | null, productId: string): { owner: RoleScope } | Record<string, never> {
  return owner && !(owner.kind === "product" && owner.id === productId) ? { owner } : {};
}

/** The words a row is named by, as the Backlog's bridge, the Roadmap and the status bar say it. */
export function rowName(
  row: Pick<RowIdentity, "kind" | "epicId" | "todoId" | "journeyId">,
  world: {
    epics: ReadonlyMap<string, Pick<OrderEpic, "ref" | "title">>;
    journeys?: ReadonlyMap<string, OrderJourney>;
    todos?: ReadonlyMap<string, Pick<ListedTodo, "ref" | "title">>;
  },
  todoRef?: string,
): string {
  switch (row.kind) {
    case "milestone": {
      const m = row.todoId ? world.todos?.get(row.todoId) : undefined;
      return m ? `${m.ref} ${m.title}` : "A milestone";
    }
    case "epic": {
      const epic = row.epicId ? world.epics.get(row.epicId) : undefined;
      return epic ? `${epic.ref} ${epic.title}` : "An epic";
    }
    case "journey": {
      const j = row.journeyId ? world.journeys?.get(row.journeyId) : undefined;
      return j ? `${j.ref} ${j.title}` : "A journey";
    }
    case "todo": {
      const ref = todoRef ?? (row.todoId ? world.todos?.get(row.todoId)?.ref : undefined);
      return ref ? `${ref}, filed by hand` : "Filed by hand";
    }
  }
}

/** The ref a row is named by (AFK-13320): its milestone's, epic's, journey's or own todo's, none for a fallback `rowName` words without one. */
export function rowRef(
  row: Pick<RowIdentity, "kind" | "epicId" | "todoId" | "journeyId">,
  world: Parameters<typeof rowName>[1],
  todoRef?: string,
): string | undefined {
  switch (row.kind) {
    case "milestone":
      return row.todoId ? world.todos?.get(row.todoId)?.ref : undefined;
    case "epic":
      return row.epicId ? world.epics.get(row.epicId)?.ref : undefined;
    case "journey":
      return row.journeyId ? world.journeys?.get(row.journeyId)?.ref : undefined;
    case "todo":
      return todoRef ?? (row.todoId ? world.todos?.get(row.todoId)?.ref : undefined);
  }
}

/**
 * Whether a todo has a place in its product's order, on Activity or not
 * (AFK-5675): a placed row holds it, upkeep's order does, or a placed row
 * pulls it. An incident's mark alone is no place, since taking a todo off
 * Activity clears it. What End it's hint in the Inbox says comes next.
 */
export function hasPlace(order: ProductOrder, todo: Pick<ListedTodo, "id" | "upkeepPosition">): boolean {
  if (order.pulled.has(todo.id)) return true;
  const key = order.rowOf.get(todo.id);
  if (key === undefined) return false;
  if (key === UPKEEP) return todo.upkeepPosition !== null;
  return order.rows.some((r) => r.key === key && r.state === "placed");
}
