import { dayKey } from "./board-calendar";
import { acceptedAmendmentFor } from "./store/bound/amendments";
import { listIncidentChecks, listStaleAsks, listUpkeepOrders } from "./store/bound/delivery-lead";
import { getDoc, signedDocFor } from "./store/bound/docs";
import { landingsLandedSince } from "./store/bound/landings";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession, listStartEvents } from "./store/bound/sessions";
import { startFailure } from "./first-turn";
import { STALE_AFTER_MS, type StaleAsk } from "./domain/delivery-chains";
import { isResumable, isRoleJob } from "./domain/sessions";
import { type ListedTodo, type RecheckOn, type TodoAwait, type TodoWait } from "./domain/todos";
import { conditionRules } from "./awaits";
import { conditionOf, isCondition } from "./live-condition";
import { answersAsFiler } from "./job-profiles";
import { inLine, type ProductOrder } from "./order";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";
import { notNow } from "./standing";
import { isSentBack } from "./holds";
import { readOrders } from "./order-read";
import { PARK_STALE_MS } from "./rest";
import type { ParkFacts } from "./park-stuck-types";
import { loopLine, type StandingLoop } from "./wait-loops";
import { loopFor, type Sees } from "./loop-sight";
import { floorReadsScore, headsTiers, namesFloor, sizesFirst } from "./upkeep-weigh";
import { STOP_LIFTS } from "./stop-words";

/**
 * The Delivery lead's reads (AFK-1189, P9 of AFK-1179's plan): its balance
 * standard, upkeep and incidents as the order has them, the todos that have
 * sat unmoved long enough to ask about, and its last day's record. Its
 * tools, its sweep and its page read these, so all three agree.
 */

/** The accepted balance standard on this product, or null: the role orders nothing and asks no one without one (Decided 13, 14). */
export async function acceptedStandard(productId: string): Promise<{ id: string; acceptedAt: string } | null> {
  const doc = await signedDocFor(productId, "delivery_lead");
  return doc?.acceptedAt ? { id: doc.id, acceptedAt: doc.acceptedAt } : null;
}

/**
 * Whether this product's accepted standard weighs upkeep by likelihood, with
 * a floor and expiry (AFK-2930): it carries the amendment's section. Until
 * it does, nothing is marked below the floor and nothing expires.
 */
export async function standardWeighs(productId: string): Promise<boolean> {
  const standard = await acceptedStandard(productId);
  if (!standard) return false;
  return namesFloor((await getDoc(standard.id))?.content ?? "");
}

/**
 * Whether this product's accepted standard's floor reads the Delivery lead's
 * score at any likelihood (AFK-7258): it carries the new floor wording, so a
 * tier 6 or 7 score holds an open upkeep todo below the floor at once.
 */
export async function standardReadsScore(productId: string): Promise<boolean> {
  const standard = await acceptedStandard(productId);
  if (!standard) return false;
  return floorReadsScore((await getDoc(standard.id))?.content ?? "");
}

/**
 * Whether this product's accepted standard takes the smaller todo first
 * within a step (AFK-6888): it carries the size rule's words, so
 * `sequenceUpkeep` fills each later tier's slots smallest first.
 */
export async function standardSizesFirst(productId: string): Promise<boolean> {
  const standard = await acceptedStandard(productId);
  if (!standard) return false;
  return sizesFirst((await getDoc(standard.id))?.content ?? "");
}

/**
 * Whether this product's accepted standard lets the lead head a tier
 * (AFK-7255): it carries the closing-window rule's words, so
 * `sequenceUpkeep` keeps an entry marked `heads` first in its tier.
 */
export async function standardHeadsTiers(productId: string): Promise<boolean> {
  const standard = await acceptedStandard(productId);
  if (!standard) return false;
  return headsTiers((await getDoc(standard.id))?.content ?? "");
}

/** This product's order, as the sweep reads it. */
export async function orderOf(productId: string): Promise<ProductOrder | null> {
  return (await readOrders()).byProduct.get(productId) ?? null;
}

/**
 * When a todo last moved: an edit, a person placing it, a wait lifting, or
 * its filer answering the Delivery lead about it. Rank writes from a drag
 * never count, as `rankedAt` already says.
 */
export function lastMoved(todo: ListedTodo, answeredAt: string | null = null): string {
  return [todo.updatedAt, todo.rankedAt, todo.awaitLiftedAt, answeredAt]
    .filter((t): t is string => t !== null)
    .reduce((a, b) => (b > a ? b : a));
}

/**
 * The open todos that have sat unmoved for about two weeks (Decided 16) and
 * are not already out with their filer: not on Activity, not iced, scheduled
 * or waiting, not an incident (those are checked apart), and not held. Oldest
 * first.
 */
export function staleTodos(todos: readonly ListedTodo[], asks: readonly StaleAsk[], now: Date): ListedTodo[] {
  const open = new Set(asks.filter((a) => a.answeredAt === null).map((a) => a.todoId));
  const answered = new Map<string, string>();
  for (const a of asks) {
    if (a.answeredAt && (answered.get(a.todoId) ?? "") < a.answeredAt) answered.set(a.todoId, a.answeredAt);
  }
  const cutoff = new Date(now.getTime() - STALE_AFTER_MS).toISOString();
  return todos
    .filter((t) => inLine(t) && t.incidentAt === null && !open.has(t.id))
    .map((t) => ({ t, moved: lastMoved(t, answered.get(t.id) ?? null) }))
    .filter(({ moved }) => moved < cutoff)
    .sort((a, b) => a.moved.localeCompare(b.moved))
    .map(({ t }) => t);
}

/** How long a filer's answer about a stuck chain quiets it, and how old an undated machine wait gets before it counts (AFK-1537). */
export const STUCK_QUIET_MS = 7 * 24 * 3_600_000;

/**
 * Why a wait of a kind the Backlog and a parked Do share counts as stuck
 * now, or null where something still owns it (AFK-1537, AFK-2556), read off
 * its record in `CONDITIONS`, so both holders judge it alike: past its
 * re-check date; with none, at once where nothing lifts it by itself (a
 * written condition, Colima's restart), and a week after it was set where a
 * machine route does (an install, a check, a delivery). A parked Do's wait
 * whose record says `parkedNotByAge` counts only by its re-check date.
 * `setAt` is when the wait was set, null where nobody can say: then only the
 * re-check date and a rule of at once count. `since` is when it became stuck, so the
 * walk can tell a park surfaced for this from one surfaced before.
 */
export function stuckCondition(
  wait: TodoAwait,
  held: { how: "parked" | "waits"; recheckOn: string | null; setAt: string | null },
  now: Date,
): { why: string; since: string } | null {
  const rules = conditionRules(wait);
  if (held.recheckOn) {
    if (boardDay(now) <= held.recheckOn) return null;
    return { why: `the re-check date on its wait, ${held.recheckOn}, has passed`, since: after(`${held.recheckOn}T00:00:00Z`, 24 * 3_600_000) };
  }
  if (held.how === "parked" && rules.parkedNotByAge) return null;
  if (rules.undated !== "week") return { why: rules.undated.atOnce, since: held.setAt ?? "" };
  if (!held.setAt || held.setAt > new Date(now.getTime() - STUCK_QUIET_MS).toISOString()) return null;
  return { why: `its wait was set on ${boardDay(held.setAt)}, over a week ago, with no re-check date`, since: after(held.setAt, STUCK_QUIET_MS) };
}

function after(at: string, ms: number): string {
  return new Date(Date.parse(at) + ms).toISOString();
}

/** Why nothing will ever lift a Backlog wait, where the await sweep found so: an install wait on a commit off afk's main (AFK-11130), or an occurrence wait whose subject is gone (AFK-11802). */
function cannotLift(wait: TodoAwait): string | null {
  return wait.kind === "install" || wait.kind === "occurrence" ? wait.impossible ?? null : null;
}

/** Why the Backlog wait standing on a todo counts as stuck now, or null (`stuckCondition`): one nothing will ever lift at once. */
export function stuckWait(
  todo: Pick<ListedTodo, "awaits" | "awaitSetAt" | "awaitRecheckOn" | "createdAt">,
  now: Date,
): string | null {
  if (!todo.awaits) return null;
  // Ahead of its re-check date, which wait_for's install takes: nothing will ever lift it (AFK-11130).
  const never = cannotLift(todo.awaits);
  if (never) return never;
  return stuckCondition(todo.awaits, { how: "waits", recheckOn: todo.awaitRecheckOn, setAt: todo.awaitSetAt ?? todo.createdAt }, now)?.why ?? null;
}

/**
 * How long a hold whose next move is a session's sits before it counts as
 * stuck (AFK-1576): two days. Each of those moments tells the ops manager
 * at once — a send-back and a hand-back message or wake it, and an accepted
 * amendment tells it to derive its writes — so a day covers a wake that
 * fails and the next day's turn, and the Delivery lead's batches go once a
 * day: two means a whole day passed with the ops manager's move owed.
 */
export const SESSION_HOLD_MS = 2 * 24 * 3_600_000;

/**
 * Why a hold the work needs counts as stuck now, or null (AFK-1576): one
 * whose next move is the ops manager's, not the user's, unmoved for
 * `SESSION_HOLD_MS` since that move fell to it or its last edit. That is an
 * ask the user sent back, which has left their Inbox until the ops manager
 * raises it again; an ask handed back as work, placed but waiting on the
 * ops manager's readiness check; or a trust todo whose amendment the user
 * accepted and nobody has closed (`owedSince`, when it was
 * accepted). A hold waiting on the user — an Accept, an ask's steps — is
 * moving, and gets null.
 */
export function sessionHold(
  todo: ListedTodo,
  owedSince: ReadonlyMap<string, string>,
  inOrder: ReadonlySet<string>,
  now: Date,
): string | null {
  let since: string | null = null;
  let why = "";
  if (isSentBack(todo)) {
    since = todo.sentBackAt;
    why = `${todo.ref} is an ask the user sent back, and the ops manager has not raised it again`;
  } else if (
    todo.hold === null &&
    todo.handedBackAt !== null &&
    inOrder.has(todo.id) &&
    todo.readinessAskedAt !== null &&
    todo.readinessCheckedAt === null
  ) {
    since = todo.handedBackAt;
    why = `${todo.ref} is an ask handed back as work, waiting on the ops manager's readiness check before anything starts it`;
  } else if (todo.hold === "trust" && owedSince.has(todo.id)) {
    since = owedSince.get(todo.id)!;
    why = `${todo.ref} is a trust todo whose amendment the user accepted, and the ops manager has not closed it`;
  }
  if (since === null) return null;
  const moved = todo.updatedAt > since ? todo.updatedAt : since;
  if (moved >= new Date(now.getTime() - SESSION_HOLD_MS).toISOString()) return null;
  return `${why}, unmoved since ${boardDay(moved)}`;
}

/**
 * `stuckChains`'s `owedSince` (AFK-1576): each open trust todo among
 * `todos` whose amendment the user accepted, with when: it owes only its
 * close, since no entry write follows from it (AFK-1010).
 */
export async function owedTrustSince(todos: readonly ListedTodo[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const t of todos) {
    if (t.hold !== "trust" || t.state !== "open") continue;
    const at = (await acceptedAmendmentFor(t.id))?.answeredAt;
    if (at) out.set(t.id, at);
  }
  return out;
}

/**
 * Why a parked or resting card on Activity counts as stuck now, or null
 * (AFK-1924): only what waking its Do can't fix, since the park sweep
 * revives it with whatever it can act on (`impossibleWait`). Nothing is
 * judged while a session is live on it, nor while an open need holds it,
 * since the walk follows that need instead.
 * - A rest whose hour, or a wait met, came over a day ago, and its Do was
 *   never revived. Not while revives are held (the kill switch, or the
 *   cell paused), which holds them all.
 * - A clock rest that has stood a week, counted from the first rest of the
 *   run so a re-rest doesn't reset it: its reason is prose, which nothing
 *   lifts by itself, so it is judged by age as an undated machine wait is.
 * - A wait a Backlog todo can have too (AFK-2247), judged by the rule
 *   `stuckWait` reads there (`stuckCondition`, AFK-2556). An install is a
 *   person's act (`personsAct`), which no card puts in front of the user
 *   until the ops manager places one.
 *
 * `since` is when it became stuck, so the walk can tell a park the park
 * sweep surfaced for this from one it surfaced before (one ask per wait).
 * A Do that never revived is what a surfacing already says, so any one
 * counts for it.
 */
export function stuckPark(
  todo: Pick<ListedTodo, "restAt" | "waitMetAt"> & { waitOn?: TodoWait | null },
  facts: ParkFacts,
  needHeld: boolean,
  now: Date,
  revivesHeld = false,
): { why: string; since: string; personsAct: boolean } | null {
  if (facts.live || needHeld) return null;
  const said = (why: string, since: string, personsAct = false) => ({ why, since, personsAct });
  const dayAgo = new Date(now.getTime() - PARK_STALE_MS).toISOString();
  if (!revivesHeld) {
    if (todo.restAt && todo.restAt <= dayAgo) {
      return said(`its rest until ${todo.restAt} came over a day ago, and its Do was never revived`, "");
    }
    if (todo.waitMetAt && todo.waitMetAt <= dayAgo) {
      return said(`its wait was met on ${boardDay(todo.waitMetAt)}, over a day ago, and its Do was never revived`, "");
    }
  }
  const weekAgo = new Date(now.getTime() - STUCK_QUIET_MS).toISOString();
  if (todo.restAt && todo.restAt > now.toISOString() && facts.restSince && facts.restSince <= weekAgo) {
    return said(
      `its Do has rested since ${boardDay(facts.restSince)}, over a week, on a reason written in prose that nothing lifts by itself`,
      after(facts.restSince, STUCK_QUIET_MS),
    );
  }
  const wait = todo.waitOn;
  if (!wait || todo.waitMetAt || !isCondition(wait.kind)) return null;
  const shared = wait as TodoAwait & RecheckOn;
  const stuck = stuckCondition(shared, { how: "parked", recheckOn: shared.recheckOn ?? null, setAt: facts.waitSetAt }, now);
  return stuck && said(stuck.why, stuck.since, conditionRules(shared).personsAct);
}

/**
 * What finally holds a stuck chain (AFK-1537); `hold` is a hold whose next
 * move is a session's (AFK-1576); `park` is a parked or resting card on
 * Activity (`stuckPark`, AFK-1924); `loop` is todos each waiting on the
 * next round to the first, through needs and parked Dos' waits (AFK-2305).
 */
export type StuckKind = "wait" | "wont_do" | "iced" | "unstarted" | "hold" | "park" | "loop";

/**
 * One stuck leaf: what holds a chain that nothing is moving, and the todo
 * whose filer can move it — the waiting todo itself, for a wait; the hold
 * itself, for a hold whose next move is a session's, so its filer, the ops
 * manager, is asked; the todo carrying the need, for a need on work that is
 * won't-do, iced or that nothing will start. `holds` are the open todos behind it whose chain ends
 * here (settled with AFK-1528: one item per leaf, so one cause reaches one
 * filer).
 */
export interface StuckItem {
  todo: ListedTodo;
  leaf: ListedTodo;
  kind: StuckKind;
  why: string;
  holds: ListedTodo[];
  /** The leaf is a person's act, as `WAIT_KINDS` marks its wait: its filer asks the ops manager, kind ops. */
  personsAct: boolean;
  /** The leaf is this product's upkeep not yet ordered: the Delivery lead orders it itself and asks no one. */
  orderable: boolean;
}

/** What `stuckChains` reads, all of it already read from the store. */
export interface StuckWorld {
  /** This product's open todos. */
  todos: readonly ListedTodo[];
  /** Each open todo's unmet needs, by id, on any product. */
  needs: ReadonlyMap<string, readonly ListedTodo[]>;
  /** The todos in a readable product's order: placed rows, upkeep's order, incidents. */
  inOrder: ReadonlySet<string>;
  /** Whether a product's order can be read here; elsewhere only won't-do and iced count. */
  readable: (productId: string) => boolean;
  /** This product's upkeep not yet in its order. */
  unorderedUpkeep: ReadonlySet<string>;
  /** The Delivery lead's asks: one out, or a stuck one answered within a week, quiets its todo. */
  asks: readonly StaleAsk[];
  /** This product's trust todos accepted and still open, by id, each with when its amendment was accepted (AFK-1576). */
  owedSince?: ReadonlyMap<string, string>;
  /** What is known of each open todo on Activity (AFK-1924): without it, no chain starts or runs on through Activity. */
  parks?: ReadonlyMap<string, ParkFacts>;
  /** Revives are held board-wide or on this product's cell (the kill switch, a pause), so an overdue rest is not stuck. */
  revivesHeld?: boolean;
  /**
   * The open fixes holding a product's delivery target, where a failed
   * release Verify holds it: a delivery wait on it, a Do's or a Backlog
   * todo's, is followed on to them as a need is.
   */
  fixesHolding?: (productId: string, target: string) => readonly ListedTodo[];
  /**
   * The loops standing on the board (AFK-2305), each from its newest edge,
   * with every todo they pass through: a loop is listed on this product
   * where the todo whose edge is newest is this product's, so it is named
   * once, to that todo's filer.
   */
  loops?: readonly StandingLoop[];
  /** Any open todo by id, on any product: a loop's other todos. */
  todoById?: (id: string) => ListedTodo | undefined;
  /**
   * What the reader of a loop listed on this todo sees (AFK-2320): its
   * filer's reach, cut to its product's, since the item goes to its filer
   * through the Delivery lead, or its product's alone where that filer can't
   * be woken and the Delivery lead judges it (AFK-2330). A todo on a product
   * outside it is said without its ref, in `why` and `holds`; left out,
   * every one is named.
   */
  loopSees?: (todo: ListedTodo) => Sees;
  now: Date;
}

/**
 * The blocked work nothing is moving (AFK-1537): from each open todo that
 * waits or is held by an unmet need, down its open needs to what finally
 * holds it, a wait that is stuck (`stuckWait`), a need on a todo closed as
 * won't do (which never meets it), on an iced todo, on an open todo
 * nothing will start — not on Activity, held for a card, scheduled, or in
 * an order, or stopped by a person — or on a hold of this product whose
 * next move is a session's (`sessionHold`). Pure and store-free: detection is code,
 * and the Delivery lead spends a turn only on what this lists. A todo held
 * for a card, iced, scheduled or stopped is in somebody's hands, so no
 * chain starts there; nor does one on Activity with a session live on it.
 * A parked or resting card on Activity is walked (AFK-1924): it is stuck
 * as `stuckPark` says, unless the park sweep put it to its filer
 * (`parkSurfacedAt`) once it was, and its needs are walked as anyone's. Oldest
 * todo first.
 */
export function stuckChains(world: StuckWorld): StuckItem[] {
  const { needs, inOrder, readable, now } = world;
  const items = new Map<string, StuckItem>();
  const owedSince = world.owedSince ?? new Map<string, string>();
  // A hold is asked of its filer by ref, which ask_filers takes on this product alone.
  const home = new Set(world.todos.map((t) => t.productId));
  const add = (todo: ListedTodo, leaf: ListedTodo, kind: StuckKind, why: string, path: readonly ListedTodo[], personsAct = false) => {
    const key = `${kind} ${todo.id} ${leaf.id}`;
    let item = items.get(key);
    if (!item) {
      item = {
        todo,
        leaf,
        kind,
        why,
        holds: [],
        personsAct,
        orderable: kind === "unstarted" && world.unorderedUpkeep.has(leaf.id),
      };
      items.set(key, item);
    }
    for (const t of path) if (t.id !== todo.id && !item.holds.some((h) => h.id === t.id)) item.holds.push(t);
  };
  const parked = (t: ListedTodo) => {
    const facts = world.parks?.get(t.id);
    return facts && !facts.live ? facts : null;
  };
  const walk = (t: ListedTodo, path: readonly ListedTodo[]) => {
    const facts = t.onActivityAt !== null ? parked(t) : null;
    if (facts) {
      const needHeld = (needs.get(t.id) ?? []).some((n) => n.state === "open");
      const stuck = stuckPark(t, facts, needHeld, now, world.revivesHeld);
      // One ask per wait: the park sweep already put this park to its filer, once it was stuck.
      if (stuck && !(t.parkSurfacedAt && t.parkSurfacedAt >= stuck.since)) add(t, t, "park", stuck.why, path, stuck.personsAct);
    } else {
      const why = stuckWait(t, now);
      // One the await sweep found nothing will lift is no person's act: its filer fixes the sha (AFK-11130).
      if (why) add(t, t, "wait", why, path, Boolean(t.awaits && !cannotLift(t.awaits) && conditionRules(t.awaits).personsAct));
    }
    const below = [...path, t];
    for (const n of needs.get(t.id) ?? []) follow(t, n, path, below, `it needs ${n.ref}`);
    // A delivery wait on a target a failed release Verify holds waits on its open fixes.
    // Its one live condition (`conditionOf`): a parked Do's only while its card is walked as parked.
    const condition = conditionOf(facts ? t : { awaits: t.awaits, awaitRecheckOn: t.awaitRecheckOn });
    const delivery = condition?.wait.kind === "delivery" ? condition.wait : null;
    if (delivery && world.fixesHolding) {
      for (const fix of world.fixesHolding(t.productId, delivery.target)) {
        follow(t, fix, path, below, `it waits on ${delivery.target}, held by the fix ${fix.ref} a failed release Verify filed`);
      }
    }
  };
  /** One thing `t` waits on, `n`, said as `needs` ("it needs SHOP-12"): what holds it, or on down its own chain. */
  const follow = (t: ListedTodo, n: ListedTodo, path: readonly ListedTodo[], below: readonly ListedTodo[], needs: string) => {
    const held = n.state === "open" && home.has(n.productId) ? sessionHold(n, owedSince, inOrder, now) : null;
    if (held) {
      add(n, n, "hold", held, below);
    } else if (n.state !== "open") {
      if (n.outcome !== "done") add(t, n, "wont_do", `${needs}, closed as won't do, which never meets it`, path);
    } else if (isIced(n)) {
      add(t, n, "iced", `${needs}, which is iced`, path);
    } else if (n.onActivityAt !== null) {
      if (readable(n.productId) && parked(n) && !below.some((b) => b.id === n.id)) walk(n, below);
    } else if (n.hold !== null || isScheduled(n) || !readable(n.productId)) {
      return;
    } else if (n.stoppedAt !== null) {
      add(t, n, "unstarted", `${needs}, which a person stopped: ${STOP_LIFTS}`, path);
    } else if (!inOrder.has(n.id)) {
      add(t, n, "unstarted", `${needs}, which is in no placed row and not in upkeep's order, so nothing will start it`, path);
    } else if (!below.some((b) => b.id === n.id)) {
      walk(n, below);
    }
  };
  // A loop never meets a leaf, so the walk can't see it: each is named once, on its newest edge (AFK-2305).
  const mineById = new Map(world.todos.map((t) => [t.id, t]));
  for (const loop of world.loops ?? []) {
    const newest = loop.edges[0];
    const todo = mineById.get(newest.fromId);
    const leaf = todo ? (mineById.get(newest.toId) ?? world.todoById?.(newest.toId)) : undefined;
    if (!todo || !leaf) continue;
    const sees = world.loopSees?.(todo) ?? (() => true);
    const holds = loop.edges.slice(1).flatMap((e) => {
      const t = mineById.get(e.fromId) ?? world.todoById?.(e.fromId);
      return t && sees(t.productId) ? [t] : [];
    });
    const why = `it is in a loop, each waiting on the next for ever: ${loopLine(loopFor(loop.edges, sees))}. The newest edge is ${todo.ref}'s, so cut it, or split the step one side waits on into a todo of its own`;
    add(todo, sees(leaf.productId) ? leaf : todo, "loop", why, [todo, ...holds]);
  }
  for (const t of world.todos) {
    // In somebody's hands: a hold, or a person's not-now (`standing.ts`, AFK-2011).
    if (t.state !== "open" || t.hold !== null || notNow(t)) continue;
    if (t.onActivityAt !== null) {
      if (parked(t)) walk(t, []);
      continue;
    }
    if (t.awaits === null && (needs.get(t.id) ?? []).length === 0) continue;
    walk(t, []);
  }
  const cutoff = new Date(now.getTime() - STUCK_QUIET_MS).toISOString();
  const quiet = new Set(
    world.asks.filter((a) => a.answeredAt === null || (a.kind === "stuck" && a.answeredAt > cutoff)).map((a) => a.todoId),
  );
  return [...items.values()]
    .filter((i) => !quiet.has(i.todo.id))
    .sort((a, b) => a.todo.createdAt.localeCompare(b.todo.createdAt) || a.leaf.ref.localeCompare(b.leaf.ref));
}

/**
 * Why an open ask's filer is dead (AFK-1349), or null where it may still
 * answer: a session the store no longer has; a role whose job is off; a
 * session that is no role and has no conversation to resume; or one whose
 * start after the ask failed (`startFailure`) — the stuck-ask rule, which
 * also reads the asks of afk's first sweep that nothing closed. A role
 * filer that is on is never dead for want of a conversation: it is reached
 * as its role, fresh where it is cold. The Delivery lead judges a dead
 * filer's todos itself, and none goes to the user.
 */
export async function deadFilerWhy(ask: StaleAsk): Promise<string | null> {
  if (ask.answeredAt !== null || ask.filerSessionId === null) return null;
  return await deadSessionWhy(ask.filerSessionId, ask.askedAt);
}

/**
 * Why this session can no longer answer what was put to it at `since`, or
 * null where it may: `deadFilerWhy`'s reading of a filer, which the park
 * sweep also reads of a parked Do's origin (AFK-2306). With `since` null,
 * a failed start is not read.
 */
export async function deadSessionWhy(sessionId: string, since: string | null): Promise<string | null> {
  const filer = await getSession(sessionId);
  if (!filer) return "the store no longer has its session";
  if (!answersAsFiler(filer)) return "it was a Verify, which answers nothing";
  const job = filer.job;
  const role = filer.altitude === "product" && isRoleJob(job);
  if (role && !(await getProduct(filer.attachId))?.rolesOn.includes(job)) return "its role is off";
  if (!role && !isResumable(filer)) return "it has no conversation to resume";
  return since === null ? null : startFailure(await listStartEvents(filer.id, since));
}

/** The open asks among `asks` whose filer is dead, each with why: the Delivery lead's to judge. */
export async function deadFilerAsks(asks: readonly StaleAsk[]): Promise<{ ask: StaleAsk; why: string }[]> {
  const out: { ask: StaleAsk; why: string }[] = [];
  for (const ask of asks) {
    const why = await deadFilerWhy(ask);
    if (why) out.push({ ask, why });
  }
  return out;
}

/** The installation's day a time falls on, `YYYY-MM-DD` (AFK-2761): what "one batch a day" counts in. */
export function boardDay(at: Date | string): string {
  return dayKey(new Date(at));
}

/** The filers already sent a daily batch on `now`'s day: a session id, or null for the user. */
export function filersAskedToday(asks: readonly StaleAsk[], now: Date): Set<string | null> {
  const today = boardDay(now);
  return new Set(asks.filter((a) => a.kind !== "incident" && boardDay(a.askedAt) === today).map((a) => a.filerSessionId));
}

/** What a filer is called on the page: its ref, or its title, or "you". */
export async function filerName(filerSessionId: string | null): Promise<string> {
  if (filerSessionId === null) return "you";
  const session = await getSession(filerSessionId);
  if (!session) return "a session the store no longer has";
  if (session.ref) return session.ref;
  return session.altitude === "todo" ? ((await getTodo(session.attachId))?.ref ?? session.title) : session.title;
}

/** A day back from `now`: what "its last day" means on the page and in the role's reads. */
export function dayBefore(now: Date): string {
  return new Date(now.getTime() - 24 * 3_600_000).toISOString();
}

/** What the page shows: the standard, and the last day's orders, checks and asks with their filers named. */
export async function deliveryLeadDay(productId: string, now: Date = new Date()) {
  const since = dayBefore(now);
  const [standard, orders, checks, asks] = await Promise.all([
    acceptedStandard(productId),
    listUpkeepOrders(productId, since, 1),
    listIncidentChecks(productId, since),
    listStaleAsks(productId, since),
  ]);
  const order = await orderOf(productId);
  const todos = new Map<string, { ref: string; title: string }>();
  for (const t of order ? [...order.upkeep.ordered, ...order.upkeep.unordered, ...order.incidents] : []) todos.set(t.id, { ref: t.ref, title: t.title });
  const named = async (id: string): Promise<{ ref: string; title: string }> => {
    const known = todos.get(id);
    if (known) return known;
    const t = await getTodo(id);
    return t ? { ref: t.ref, title: t.title } : { ref: "?", title: "a todo the store no longer has" };
  };
  const filers = new Map<string | null, StaleAsk[]>();
  for (const a of asks) filers.set(a.filerSessionId, [...(filers.get(a.filerSessionId) ?? []), a]);
  const last = orders.at(0);
  return {
    standard,
    order: last
      ? {
          at: last.createdAt,
          entries: await Promise.all(last.entries.map(async (e) => ({ ...e, title: (await named(e.todoId)).title }))),
          total: order ? order.upkeep.ordered.length : last.entries.length,
        }
      : null,
    checks: await Promise.all(checks.map(async (c) => ({ ...c, ...(await named(c.todoId)) }))),
    asks: await Promise.all(
      [...filers].map(async ([filer, of]) => {
        const todos = await Promise.all(
          of.map(async (a) => ({ ...a, ...(await named(a.todoId)), judged: await judgedByLead(a), dead: await deadFilerWhy(a) })),
        );
        return {
          filer: await filerName(filer),
          filerSessionId: filer,
          // Its filer couldn't be woken (AFK-1349): the Delivery lead judges, or judged, its todos.
          unwoken: todos.some((t) => t.judged || t.dead !== null),
          todos,
        };
      }),
    ),
  };
}

/** Whether a filer's ask was answered by the Delivery lead itself, as it answers a dead filer's (AFK-1349). */
async function judgedByLead(ask: StaleAsk): Promise<boolean> {
  if (ask.filerSessionId === null || ask.answeredBySessionId === null || ask.answeredBySessionId === ask.filerSessionId) return false;
  return (await getSession(ask.answeredBySessionId))?.job === "delivery_lead";
}

/**
 * The landings on this product after `since`, as the role reads what work
 * landed. Deliberately not line speed's `landedIn` (2.8): this reads which
 * commits reached main for a delivery, and a delivery carries the lander's
 * own landings of the document store too, which line speed leaves out. It
 * shows no count, so nothing here can disagree with Speed's (AFK-2374).
 */
export async function landingsSince(productId: string, since: string) {
  return (await landingsLandedSince(since))
    .filter((l) => l.productId === productId)
    .map((l) => ({ repo: l.repoName, ref: l.ref.replace(/^s\//, "").replace(/\/$/, ""), branch: l.branch, sha: l.landedSha, at: l.endedAt }));
}
