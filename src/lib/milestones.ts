import { openDeferredQuestionsForTodos } from "./store/bound/deferred-questions";
import { closureEdges } from "./store/bound/needs";
import { getProduct, listProductNames, todosByIds } from "./store/bound/products";
import { listMilestoneIds } from "./store/bound/roadmap";
import type { Actor } from "./domain/jobs";
import type { ListedTodo, TodoFiledBySession } from "./domain/todos";
import { storedCards } from "./deferred-questions";
import { isAwaiting } from "./awaits";
import { waitsOnWords } from "./wait-kinds";
import { isSentBack } from "./holds";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";
import { keptSchedule } from "./schedule-kept";
import type { ProductSchedule } from "./order-horizon";
import { scheduleOf } from "./schedule-failed";
import { standingOf, type Standing } from "./milestone-eta";
import { milestoneDate, type DateInput, type DateNeed, type MilestoneDate } from "./milestone-date";
import { dayWords } from "./milestone-words";
import { remember } from "./read-memo";
import type { ClosureEdge } from "./store/needs";
import { sessionFor } from "./ref-sight";
import { startableNow } from "./start-order";
import { waitingForWork, type OrderRow } from "./order";
import { sessionsNamed } from "./todo-maps";
import { EVERYTHING, seesProduct, type Sight } from "./sight";

/**
 * A product's milestones as a milestone's page reads them (AFK-2676): each
 * a todo for a final act, whose needs are what must close first. Since
 * AFK-3591 each is a row of the order, holding its needs where it is placed
 * (`productOrder`); this only reads. Since AFK-2905 each says what's left
 * and how that moved (`milestone-eta.ts`), in place of a count of done that
 * rose while a milestone moved away. Since AFK-3146 its date is the
 * schedule's (`milestone-date.ts`), at the product's own pace.
 */
export interface MilestoneLine extends Omit<Standing, "joined" | "apart"> {
  ref: string;
  title: string;
  /**
   * Where its row stands in the order (AFK-13313), as the line under its
   * title says it: placed, held in *Not placed yet*, iced, or kept off
   * Plan's page while it waits for work (`waitingForWork`, AFK-12521).
   */
  row: MilestoneRow;
  /** When the schedule finishes it, or why it never does. */
  date: MilestoneDate;
  /** The user's stored questions held by a todo under it. */
  questions: number;
  /** Open asks under it that wait on the user. */
  asks: number;
  /**
   * What starts next: the first todo of its own row the sweep could start
   * (AFK-3591), the milestone itself last, else the first under it in
   * another product's start order. `product` names
   * that other product; `ref` and `title` are null where the reader can't
   * see it.
   */
  next: { ref: string | null; title: string | null; product: string | null } | null;
}

/** Where a milestone's row stands in its product's order. */
export type MilestoneRow = "placed" | "not_placed" | "iced" | "waiting";

/** Where a milestone's row stands: Plan's row state, or waiting for work where Plan's page keeps it off. */
export function milestoneRow(row: Pick<OrderRow, "kind" | "state" | "todoId"> | undefined, waiting: (r: Pick<OrderRow, "kind" | "state" | "todoId">) => boolean): MilestoneRow {
  if (!row) return "not_placed";
  if (waiting(row)) return "waiting";
  return row.state === "placed" ? "placed" : row.state === "iced" ? "iced" : "not_placed";
}

/** Where a need stands, as a row on the milestone's page says it. */
export type NeedState = "open" | "on Activity" | "iced" | "done" | "won't do";

/**
 * One need on a milestone's page (AFK-2905): its ref and title, null on a
 * product the reader can't see, its state, when it joined, and who added
 * it: a session (hidden where the reader can't see it), a person, or
 * nobody recorded (null).
 */
export interface NeedRow {
  ref: string | null;
  title: string | null;
  state: NeedState;
  at: string;
  adder: { session: TodoFiledBySession } | { person: Actor } | null;
}

/**
 * A milestone's *Where it stands*: its line, what joined since the movement
 * line's moment, and the amendments and asks counted apart; and the pace its
 * date is at, the product's own, `chosen` where someone chose it rather than
 * last week's rate.
 */
export interface MilestoneStanding extends MilestoneLine {
  joined: NeedRow[];
  apart: NeedRow[];
  pace: { perDay: number; chosen: boolean };
}

/** What under one milestone waits on the user: its todos' stored questions, and its open asks. */
export function closureWaits(closure: readonly ListedTodo[], questionsByTodo: ReadonlyMap<string, number>): Pick<MilestoneLine, "questions" | "asks"> {
  return {
    questions: closure.reduce((n, t) => n + (questionsByTodo.get(t.id) ?? 0), 0),
    asks: closure.filter((t) => t.state === "open" && t.hold === "ask" && !isIced(t) && !isScheduled(t) && !isSentBack(t)).length,
  };
}

/** A need's state on the page. */
export function needState(t: ListedTodo): NeedState {
  if (t.state === "closed") return t.outcome === "done" ? "done" : "won't do";
  if (t.onActivityAt !== null) return "on Activity";
  return isIced(t) ? "iced" : "open";
}

/** A need row as kept for every reader: the product it is on, which the cut reads and never sends. */
type KeptRow = NeedRow & { productId: string };

/**
 * A milestone as worked out once for every reader (AFK-2752): `next` keeps
 * the product it was found on, which `milestonesAsSeen` reads to cut it and
 * never sends, and the page's rows keep theirs (AFK-2905).
 */
export type KeptMilestone = Omit<MilestoneLine, "next" | "date"> & {
  next: (NonNullable<MilestoneLine["next"]> & { productId: string }) | null;
  joined: KeptRow[];
  apart: KeptRow[];
  /** What its date is read from at any pace. */
  dating: DateInput;
};

/**
 * A product's milestones as `keptMilestones` works them out, remembered for
 * every tab and every pace until a table it read is written (AFK-2752), with
 * the product's name for their date's words. Null where there is no product.
 */
export async function rememberedMilestones(productId: string): Promise<{ slug: string; milestones: KeptMilestone[] } | null> {
  return remember(
    `milestones ${productId}`,
    async () => {
      const product = await getProduct(productId);
      return product ? { slug: product.slug, milestones: await keptMilestones(productId, Date.now(), product.rolesOn) } : null;
    },
    { keep: (v) => v !== null },
  );
}

/**
 * Why the schedule leaves a todo out, from its own standing, as a date's
 * words say it ("is iced"), or null where nothing of its own does. One
 * awaiting its readiness check is `unchecked`; `unseen` words it for a
 * reader who can't see its product, saying nothing of the wait itself.
 */
export function outWords(t: ListedTodo, unchecked: boolean, unseen = false): string | null {
  if (t.stoppedAt !== null) return "is stopped";
  if (isIced(t)) return "is iced";
  // For a reader who can't see its product, nothing of the wait itself: its day, condition, secret or commit is that board's.
  if (unseen && (isScheduled(t) || isAwaiting(t))) return "is waiting";
  if (isScheduled(t)) return `waits until ${dayWords(t.surfacesOn!)}`;
  if (isAwaiting(t)) {
    const said = waitsOnWords(t.awaits!);
    return t.awaits!.kind === "written" ? `waits until ${said}` : `waits on ${said.charAt(0).toLowerCase()}${said.slice(1)}`;
  }
  if (unchecked) return "waits for the readiness check";
  return null;
}

/** A milestone's open needs down its edges, deepest first, each with its own open needs: what its date reads. */
export function walkOf(
  milestoneId: string,
  edges: readonly ClosureEdge[],
  todos: ReadonlyMap<string, ListedTodo>,
  need: (t: ListedTodo) => Omit<DateNeed, "ref" | "productId" | "needs">,
): DateNeed[] {
  const below = new Map<string, string[]>();
  for (const e of edges) below.set(e.parent, [...(below.get(e.parent) ?? []), e.id]);
  const isOpen = (id: string) => todos.get(id)?.state === "open";
  const out: DateNeed[] = [];
  const seen = new Set<string>([milestoneId]);
  const visit = (id: string) => {
    for (const child of below.get(id) ?? []) {
      if (seen.has(child) || !isOpen(child)) continue;
      seen.add(child);
      visit(child);
      const t = todos.get(child)!;
      const needs = (below.get(child) ?? []).filter(isOpen).map((n) => todos.get(n)!.ref);
      out.push({ ref: t.ref, productId: t.productId, needs, ...need(t) });
    }
  };
  visit(milestoneId);
  return out;
}

/** Each line's date from one product's schedule map, at `perDay`: the Roadmap's read at its pace, and a milestone's page at the product's. */
export function datedMilestones(
  kept: readonly KeptMilestone[],
  schedules: ReadonlyMap<string, Pick<ProductSchedule, "projection">>,
  perDay: number,
  sight: Sight,
  names: ReadonlyMap<string, string>,
): MilestoneLine[] {
  const reads = {
    // A product whose cell's schedule failed throws that failure, so the strip can't be read rather than undated (AFK-8864).
    endOf: (ref: string, productId: string) => scheduleOf(schedules, productId)?.projection.todos[ref]?.endsAt ?? null,
    sees: (productId: string) => seesProduct(sight, productId),
    nameOf: (productId: string) => names.get(productId) ?? null,
  };
  return kept.map((m) => lineAsSeen(m, milestoneDate(m.dating, perDay, reads), sight));
}

/**
 * A product's open milestones with everything in sight: what the strip's
 * GET remembers for every tab. The questions are the closures' own todos',
 * read for them alone, and the orders the Roadmap's rows read too
 * (the kept schedule's, AFK-5094), so the strip reads no order of its own. Each
 * milestone's walk is read once here, for every tab and every pace: its
 * date is read off a schedule afterwards (`datedMilestones`).
 */
export async function keptMilestones(productId: string, now: number = Date.now(), rolesOn: readonly string[] = []): Promise<KeptMilestone[]> {
  const ids = await listMilestoneIds(productId);
  if (ids.length === 0) return [];
  const edges = await closureEdges(ids);
  const under = [...new Set([...edges.values()].flatMap((walk) => walk.map((e) => e.id)))];
  // One read for the milestones and everything under them.
  const todos = await todosByIds([...new Set([...ids, ...under])]);
  const closures = new Map(ids.map((id) => [id, [...new Set((edges.get(id) ?? []).map((e) => e.id))].flatMap((u) => todos.get(u) ?? [])]));
  // Through `storedCards`, which decides what counts as a card.
  const cards = await storedCards(await openDeferredQuestionsForTodos(under));
  const questionsByTodo = new Map<string, number>();
  for (const q of cards) if (q.todoId) questionsByTodo.set(q.todoId, (questionsByTodo.get(q.todoId) ?? 0) + 1);

  const productIds = new Set([productId]);
  for (const id of under) {
    const t = todos.get(id);
    if (t) productIds.add(t.productId);
  }
  // The kept schedule's orders, which the strip dates from too, so its memo stands on the keep (AFK-5094).
  const [{ orders }, productNames] = await Promise.all([keptSchedule(), listProductNames()]);
  const names = new Map(productNames.map((p) => [p.id, p.name]));
  // What awaits its readiness check, on any product: the schedule starts none of it (AFK-1563).
  const unchecked = new Set(orders.orders.flatMap((o) => [...o.unchecked]));
  // What the sweep could start now, in each product's order: the milestone's own product's first, then the others'.
  const ready = (id: string) => {
    const order = orders.byProduct.get(id);
    return order ? order.sequence.filter((t) => startableNow(order, t, now)) : [];
  };
  const own = orders.byProduct.get(productId);
  const waiting = waitingForWork(rolesOn, orders.heldWork);
  const ownReady = new Set(ready(productId).map((t) => t.id));
  const sequences = [...productIds].filter((id) => id !== productId).map(ready);

  const standings = new Map(ids.map((id) => [id, standingOf({ milestoneId: id, markedAt: todos.get(id)?.milestoneAt ?? null, edges: edges.get(id) ?? [], todos, now })]));
  const adders = await sessionsNamed([
    ...new Set([...standings.values()].flatMap((s) => [...s.joined, ...s.apart].flatMap((j) => (j.adder?.sessionId ? [j.adder.sessionId] : [])))),
  ]);
  const row = (j: Standing["joined"][number]): KeptRow[] => {
    const t = todos.get(j.id);
    if (!t) return [];
    const session = j.adder?.sessionId ? adders.get(j.adder.sessionId) : undefined;
    const adder = session ? { session } : j.adder?.person ? { person: j.adder.person } : null;
    return [{ ref: t.ref, title: t.title, state: needState(t), at: j.at, adder, productId: t.productId }];
  };

  return ids.flatMap((id) => {
    const milestone = todos.get(id);
    if (!milestone) return [];
    const closure = closures.get(id) ?? [];
    const under = new Set([id, ...closure.map((t) => t.id)]);
    // The first its own row holds that the sweep could start (AFK-3591); else, on another product, the first under it there.
    const ownRow = own?.rows.find((r) => r.key === `milestone:${id}`);
    const lane = ownRow?.todos ?? [];
    const first = lane.find((t) => ownReady.has(t.id));
    let next: KeptMilestone["next"] = first ? { ref: first.ref, title: first.title, product: null, productId } : null;
    for (const sequence of next ? [] : sequences) {
      const found = sequence.find((t) => under.has(t.id));
      if (!found) continue;
      next = {
        ref: found.ref,
        title: found.title,
        product: found.productId === productId ? null : (names.get(found.productId) ?? null),
        productId: found.productId,
      };
      break;
    }
    const { joined, apart, ...standing } = standings.get(id)!;
    // What its date reads: its open needs, each with why the schedule leaves it out and whether it waits on you, as `closureWaits` counts it.
    const walk = walkOf(id, edges.get(id) ?? [], todos, (t) => ({
      out: outWords(t, unchecked.has(t.id)),
      outUnseen: outWords(t, unchecked.has(t.id), true),
      inOrder: orders.byProduct.get(t.productId)?.inOrder.has(t.id) ?? false,
      ask: t.hold !== null,
      yours: (questionsByTodo.get(t.id) ?? 0) > 0 || (t.hold === "ask" && !isIced(t) && !isScheduled(t) && !isSentBack(t)),
    }));
    return [
      {
        ref: milestone.ref,
        title: milestone.title,
        row: milestoneRow(ownRow, waiting),
        ...standing,
        ...closureWaits(closure, questionsByTodo),
        next,
        joined: joined.flatMap(row),
        apart: apart.flatMap(row),
        dating: {
          ref: milestone.ref,
          productId,
          out: outWords(milestone, unchecked.has(id)),
          inLane: own?.inOrder.has(id) ?? false,
          walk,
        },
      },
    ];
  });
}

/**
 * The strip as one reader may see it (AFK-1131): what starts next on a
 * product they can't see is not named, nor is that product. The product
 * id it was cut by is never sent, nor the page's rows. Every figure still
 * counts what the reader can't see, since the milestone can't arrive
 * without it.
 */
function lineAsSeen({ next, joined: _joined, apart: _apart, dating: _dating, ...kept }: KeptMilestone, date: MilestoneDate, sight: Sight): MilestoneLine {
  const line = { ...kept, date };
  if (!next) return { ...line, next: null };
  const { productId, ...named } = next;
  return { ...line, next: seesProduct(sight, productId) ? named : { ref: null, title: null, product: null } };
}

/**
 * One milestone's *Where it stands* as one reader may see it (AFK-2905): a
 * need on a product they can't see keeps its state and when it joined, but
 * not its ref or title, and an adder session they can't see isn't named.
 * Null where `ref` is no milestone here. `line` is its line as
 * `datedMilestones` dated it, at the product's pace.
 */
export function standingAsSeen(
  kept: readonly KeptMilestone[],
  lines: readonly MilestoneLine[],
  ref: string,
  sight: Sight,
  pace: MilestoneStanding["pace"],
): MilestoneStanding | null {
  const m = kept.find((k) => k.ref === ref);
  const line = lines.find((l) => l.ref === ref);
  if (!m || !line) return null;
  const cut = ({ productId, adder, ...row }: KeptRow): NeedRow => {
    const seen = seesProduct(sight, productId);
    return {
      ...row,
      ref: seen ? row.ref : null,
      title: seen ? row.title : null,
      adder: adder && "session" in adder ? { session: sessionFor(adder.session, sight) } : adder,
    };
  };
  return { ...line, joined: m.joined.map(cut), apart: m.apart.map(cut), pace };
}
