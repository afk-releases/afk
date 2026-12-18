import { BY_PLATFORM, type TodoActor } from "./domain/todos";
import type { ClockSpec } from "./clock";
import { untoldDeferredAnswersFor, untoldHeldAnswersFor, todosOwedAnswers } from "./store/bound/deferred-questions";
import { knownTodoPrefixes } from "./store/bound/identity";
import { needsSinceStart, waitChainEdges } from "./store/bound/needs";
import { getProduct, listDueRests, listTodosOnActivity, setTodoOnActivity, takeClosedOffActivity, todosByIds } from "./store/bound/products";
import { indexFor } from "./repo-index";
import { unpushedShasByRepo } from "./unpushed-shas";
import { waitKind } from "./wait-kinds";
import { answersQueued, cardState, columnFor, type LiveOnCard } from "./standing";
import type { LoopEdge, LoopEdgeKind } from "./domain/wait-loops";
import { type DueRest } from "./domain/activity";
import { type Actor } from "./domain/jobs";
import { type Product } from "./domain/products";
import { type WaitChain } from "./domain/route-contracts";
import { isConnectionTool, TOOLS } from "./connections/types";
import { isLiveStatus, type HarnessSession, type SessionStatus, type StoredTodoMode } from "./domain/sessions";
import { type ActivityCardState, type Todo, type ListedTodo, type TodoHold, type TodoWait } from "./domain/todos";
import { requestSignalsFor } from "./requests/signal-read";
import { personStates } from "./store/bound/teams";

/**
 * Activity's policy: what is on the board, and nothing that runs.
 *
 * The split is `api-retry.ts`'s. `session-manager.ts` owns processes and is
 * the hottest file in the codebase; this module owns the rules — which column
 * a card sits in, what a card says about itself, and when a Done card has
 * left. So the whole board can be exercised over every case with no database,
 * no process and no clock.
 *
 * The one direction that must never reverse: **this module does not import
 * the session manager.** The manager imports it, to put a todo on the board
 * when Start runs a Do.
 *
 * The decisions behind it are ADR 0002 (the mark is one nullable column on
 * todos), ADR 0004 (a background sweep retires Done cards), ADR 0014 (the
 * line is retired, and Start runs Do) and ADR 0026 (the columns, which since
 * AFK-573 say who a card waits on). ADR 0003's supervisor went with the
 * line. ADR 0013 put
 * explorations beside the todos; AFK-216 took them off again, so the board is
 * todos alone.
 */

/**
 * How long a Done card is held after closing, once its work is pushed. Six
 * hours since AFK-216: long enough to see what landed today, short enough that
 * Done does not outgrow the columns in flight.
 */
export const DONE_HOLD_MS = 6 * 60 * 60 * 1000;

/**
 * How often the sweep asks whether a Done card has left.
 *
 * Five minutes rather than an hour: the card reads out in hours, but the
 * moment you are most likely to be watching it is the one just after you press
 * Push, and an hourly sweep would leave the nag up long after you answered it.
 */
export const SWEEP_MS = 5 * 60 * 1000;

// The seven columns are activity-order.ts's, which a browser's fixture reads without this module's store (AFK-5129).
export { ACTIVITY_COLUMNS } from "./activity-order";

// Activity's column and card rules are the standing's (AFK-2011), where every surface reads them.
export { answersQueued, cardState, columnFor, type LiveOnCard };

/** `waitChainsFor` for one card: what the preview reads. */
export async function waitChainOf(todo: ListedTodo): Promise<WaitChain | null> {
  return (await waitChainsFor([todo])).get(todo.id) ?? null;
}

/**
 * The ids of the open todos on Activity whose wait is over at `now` — the
 * ready sweep's own predicate (`listDueRests`), less a rest an open need
 * holds (AFK-1921), so the board and the sweep
 * cannot disagree about which parked Dos will resume by themselves
 * (AFK-775). `columnFor`'s 3b reads it, as do the Inbox and the Ready
 * closure.
 */
export async function dueRestIds(now = Date.now()): Promise<Set<string>> {
  return new Set((await listDueRests(new Date(now).toISOString())).filter((t) => !t.heldByNeeds).map((t) => t.id));
}

/**
 * `dueRestIds`, and beside it the cards whose wait is over but an open need
 * holds (AFK-2787), each with the refs of those needs in the order they were
 * written. A Do parked on its own needs is not among them: its wait already
 * names them. `rows` is every row `listDueRests` named, held or not. Two
 * statements, for a board.
 */
export async function restsOver(now = Date.now()): Promise<{ due: Set<string>; held: Map<string, string[]>; rows: DueRest[] }> {
  const rows = await listDueRests(new Date(now).toISOString());
  const held = await holdingRefs(heldRows(rows).map((t) => t.id));
  return { due: dueIds(rows), held, rows };
}

/**
 * `restsOver`'s due and held cards by id alone, in its one statement, for
 * Place's closure (AFK-10663), which names no holding need. A held row's
 * `heldByNeeds` already says an open need written since its Start holds it,
 * so these are the keys `restsOver`'s `held` has.
 */
export async function restIdsOver(now = Date.now()): Promise<{ due: Set<string>; held: Set<string> }> {
  const rows = await listDueRests(new Date(now).toISOString());
  return { due: dueIds(rows), held: new Set(heldRows(rows).map((t) => t.id)) };
}

/** The rows `listDueRests` named that resume by themselves: no open need holds them. */
function dueIds(rows: DueRest[]): Set<string> {
  return new Set(rows.filter((t) => !t.heldByNeeds).map((t) => t.id));
}

/** The rows an open need holds past their wait, less a park on its own needs, whose wait already names them. */
function heldRows(rows: DueRest[]): DueRest[] {
  return rows.filter((t) => t.heldByNeeds && t.waitOn?.kind !== "needs");
}

/**
 * The refs of the open needs holding one parked Do's revive (AFK-2862), in
 * the order they were written: `listDueRests`' `heldByNeeds` decides whether
 * any do, as it does for the board. Read after a save stamps the row due, so
 * the row is listed whatever the Do waits on, and a park on its own needs is
 * kept in. Empty where nothing holds it.
 */
export async function needsHolding(todoId: string, now = Date.now()): Promise<string[]> {
  const row = (await listDueRests(new Date(now).toISOString())).find((t) => t.id === todoId);
  if (!row?.heldByNeeds) return [];
  return (await holdingRefs([todoId])).get(todoId) ?? [];
}

/** The open needs written since each card's Start, by ref, for the held rows `listDueRests` named. */
async function holdingRefs(heldIds: string[]): Promise<Map<string, string[]>> {
  const needs = await needsSinceStart(heldIds);
  const held = new Map<string, string[]>();
  for (const id of heldIds) {
    const open = (needs.get(id) ?? []).filter((n) => n.state === "open").map((n) => n.ref);
    if (open.length > 0) held.set(id, open);
  }
  return held;
}

/**
 * Is this todo owed answers it has not been told (AFK-589) — the sitting's,
 * a stored card's or a holder's? `columnFor`'s 3a reads it. Asked only of a
 * todo whose wait is met, which answering stamps, so a board of quiet cards
 * costs no queries.
 */
export async function owesAnswersOf(todo: ListedTodo): Promise<boolean> {
  if (!todo.waitMetAt) return false;
  return (await untoldDeferredAnswersFor(todo.id)).length > 0 || (await untoldHeldAnswersFor(todo.id)).length > 0;
}

/** The wait kinds a chain runs on along: each an edge of the graph `waitChainEdges` reads. */
const FOLLOWS: Partial<Record<TodoWait["kind"], LoopEdgeKind>> = { todo: "todo", needs: "need", session: "session", delivery: "delivery" };

/**
 * Where each parked card's chain of waits ends (AFK-1923), keyed by todo id:
 * what `columnFor`'s fifth rule and the card's line read. A card whose wait
 * runs on nowhere is absent.
 *
 * The chain runs from the card's own unmet wait — a todo, its needs since its
 * card went on Activity (AFK-1921), the todo a Do's session name ends in, or
 * a held target's open fixes (AFK-2246) — or, on a card whose wait is over
 * but `held` by such needs (AFK-2787), from those needs; and on through each open todo it
 * reaches: one on Activity along its own unmet wait, the same way, and one
 * off it along its open needs. It ends at a person's act where it reaches a
 * hold (an ask or a trust) or a Do parked on a wait only a person lifts
 * (`personsAct`); anywhere else it ends at work. Nearest first, and within a
 * step in the order the waits were written, so `behind` is the first.
 *
 * Two statements for the whole board however long its chains (Quality
 * register Q3): the graph from every card at once, in one recursive read
 * (`waitChainEdges`), and the todos it reached that the board didn't hand in.
 */
export async function waitChainsFor(todos: ListedTodo[], held: ReadonlySet<string> = new Set()): Promise<Map<string, WaitChain>> {
  const out = new Map<string, WaitChain>();
  const parked = todos.filter(
    (t) => t.state === "open" && (held.has(t.id) || (t.waitOn && !t.waitMetAt && FOLLOWS[t.waitOn.kind])),
  );
  if (parked.length === 0) return out;
  const edges = await waitChainEdges(parked.map((t) => t.id));
  if (edges.length === 0) return out;
  const known = new Map<string, ListedTodo>(todos.map((t) => [t.id, t]));
  for (const [id, todo] of await todosByIds([...new Set(edges.map((e) => e.toId))].filter((id) => !known.has(id)))) known.set(id, todo);
  const from = new Map<string, LoopEdge[]>();
  for (const e of edges) from.set(e.fromId, [...(from.get(e.fromId) ?? []), e]);
  const along = (todo: ListedTodo): LoopEdge[] => (from.get(todo.id) ?? []).filter((e) => runsOn(todo, e));
  // A held card's wait is over, so its chain starts at the needs holding it.
  const sinceStart = (card: ListedTodo, e: LoopEdge) =>
    e.kind === "need" && card.onActivityAt !== null && Date.parse(e.at) >= Date.parse(card.onActivityAt);
  const names = new Map<string, string>();
  for (const card of parked) {
    const first = held.has(card.id) ? (from.get(card.id) ?? []).filter((e) => sinceStart(card, e)) : along(card);
    if (first.length === 0) continue;
    // In ref order: the graph's edges from one wait share its time, and say nothing of the findings' order.
    const fixes = first
      .flatMap((e) => (e.kind === "delivery" ? [{ ref: e.toRef, productId: known.get(e.toId)?.productId ?? card.productId }] : []))
      .sort((x, y) => x.ref.localeCompare(y.ref, undefined, { numeric: true }));
    const ends = endOf(card, first, along, known);
    out.set(card.id, { behind: ends.behind, fixes, ...(ends.upstream && !ends.behind ? { upstream: await upstreamOf(ends.upstream, names) } : {}) });
  }
  return out;
}

/**
 * Each chain that ends at a request, with where that request stands
 * (AFK-14299): the card's Waiting on people line says it. One read for
 * every request the chains end at, and none where they end at none, so a
 * surface that words the end reads it once, and the walks it shares with
 * every other reader of `waitChainsFor` read nothing of it.
 */
export async function withRequests(chains: Map<string, WaitChain>): Promise<Map<string, WaitChain>> {
  await Promise.all([withAskStates(chains), withRequestSignals(chains)]);
  return chains;
}

/** Each chain that ends at a request, with its signal, in one read where any does: never a chain that ends at an Ask, which `withAskStates` sets beside it. */
async function withRequestSignals(chains: Map<string, WaitChain>): Promise<void> {
  const ends = [...chains].filter(([, c]) => c.behind?.requestId);
  if (ends.length === 0) return;
  const signals = await requestSignalsFor(ends.map(([, c]) => c.behind!.requestId!));
  for (const [cardId, chain] of ends) {
    const request = signals.get(chain.behind!.requestId!);
    if (request) chains.set(cardId, { ...chain, behind: { ...chain.behind!, request } });
  }
}

/**
 * Each chain that ends at an Ask, with where its person stands on it
 * (AFK-14300): the card's line says it. One read for every Ask the chains
 * end at, and none where they end at none.
 */
async function withAskStates(chains: Map<string, WaitChain>): Promise<void> {
  const ends = [...chains].filter(([, c]) => c.behind?.act === "ask" && c.behind.askId);
  if (ends.length === 0) return;
  const states = await personStates(ends.map(([, c]) => c.behind!.askId!));
  for (const [cardId, chain] of ends) {
    const person = states.get(chain.behind!.askId!);
    if (person) chains.set(cardId, { ...chain, behind: { ...chain.behind!, person } });
  }
}

/** A linked todo a chain ends at, as its line names it: its ref, its issue's key, and the tool of the product that keeps it (AFK-2656). */
async function upstreamOf(todo: ListedTodo, names: Map<string, string>): Promise<NonNullable<WaitChain["upstream"]>> {
  if (!names.has(todo.productId)) names.set(todo.productId, (await getProduct(todo.productId))?.name ?? "");
  const tool = isConnectionTool(todo.issue!.tool) ? TOOLS[todo.issue!.tool].name : todo.issue!.tool;
  return { ref: todo.ref, productId: todo.productId, key: todo.issue!.key, where: `${names.get(todo.productId)}'s ${tool}` };
}

/** Whether a chain runs on from `todo` along `edge`: its own unmet wait on Activity, its open needs off it. */
function runsOn(todo: ListedTodo, edge: LoopEdge): boolean {
  if (todo.onActivityAt === null) return edge.kind === "need";
  if (!todo.waitOn || todo.waitMetAt || FOLLOWS[todo.waitOn.kind] !== edge.kind) return false;
  // A need written before its card last went on Activity is one a person's Start went past (`needsSinceStart`).
  return edge.kind !== "need" || Date.parse(edge.at) >= Date.parse(todo.onActivityAt);
}

/** The first person's act a chain from `card` reaches, breadth first, or null where it reaches none. */
function endOf(
  card: ListedTodo,
  first: LoopEdge[],
  along: (todo: ListedTodo) => LoopEdge[],
  known: Map<string, ListedTodo>,
): { behind: WaitChain["behind"]; upstream: ListedTodo | null } {
  const seen = new Set([card.id]);
  let upstream: ListedTodo | null = null;
  let level = first.map((edge) => ({ edge, direct: edge.kind === "todo" }));
  while (level.length > 0) {
    const next: typeof level = [];
    for (const { edge, direct } of level) {
      if (seen.has(edge.toId)) continue;
      seen.add(edge.toId);
      const todo = known.get(edge.toId);
      if (!todo) continue;
      const act = personsActOf(todo);
      if (act) return { behind: behindAt(act, todo, direct), upstream };
      if (!upstream && todo.hold === "issue" && todo.issue && todo.state === "open") upstream = todo;
      for (const e of along(todo)) next.push({ edge: e, direct: false });
    }
    level = next;
  }
  return { behind: null, upstream };
}

/** A chain's end at a person's act: a stored question or a sitting with whom it waits on, its owner until Activity's route reads its question (AFK-13961). */
function behindAt(act: NonNullable<WaitChain["behind"]>["act"], todo: ListedTodo, direct: boolean): NonNullable<WaitChain["behind"]> {
  const behind = { act, ref: todo.ref, productId: todo.productId, direct };
  if (act === "request") return { ...behind, requestId: todo.id };
  if (act === "ask") return { ...behind, askId: todo.id };
  return act === "card" || act === "sitting" ? { ...behind, whom: todo.owner } : behind;
}

/** The person's act an open todo is, or waits on, where it is one: its hold, or a Do parked on a wait only a person lifts. */
function personsActOf(todo: ListedTodo): TodoHold | TodoWait["kind"] | "click_op" | null {
  // A linked todo waits on another team, not on a person here (AFK-2655).
  if (todo.hold) return todo.hold === "issue" ? null : todo.hold === "ask" && todo.clickOp ? "click_op" : todo.hold;
  if (todo.onActivityAt === null || !todo.waitOn || todo.waitMetAt) return null;
  return waitKind(todo.waitOn).personsAct ? todo.waitOn.kind : null;
}

/** `owesAnswersOf` for a whole board: the ids of the todos owed answers, in one statement (AFK-721). */
export async function owesAnswersFor(todos: ListedTodo[]): Promise<Set<string>> {
  return await todosOwedAnswers(todos.filter((t) => t.waitMetAt).map((t) => t.id));
}

/**
 * Does this card read as having something on it — the board header's count.
 *
 * Taken from the card's own state rather than from its `session` field, so the
 * number in the header and the grounds down the column can never disagree.
 * Since AFK-266 those are two different questions: a `finished` card that has
 * been read draws exactly as `parked` does, and counting the session still
 * running underneath it would put a number on the header that nothing on the
 * board explains.
 */
export function liveCardState(state: ActivityCardState): boolean {
  return state !== "parked" && state !== "done";
}

/**
 * The header's count (AFK-673): every card `liveCardState` reads as having
 * something on it, but one whose live session is only answering another
 * todo's questions (`answering`, the ids of sessions the route woke). That
 * session is not its todo at work, and the Ready pill does not count it as a
 * Do slot either, so the two numbers agree. The card itself still draws.
 */
export function runningCount(
  cards: { state: ActivityCardState; session: { id: string } | null }[],
  answering: ReadonlySet<string>,
): number {
  return cards.filter((c) => liveCardState(c.state) && !(c.session && answering.has(c.session.id))).length;
}

/**
 * Has this Done card left Activity?
 *
 * The single rule both the sweep and the endpoint apply — one owning the
 * persistence, the other the frame — so the board is exact at every poll while
 * the row is correct within five minutes, and neither can disagree with the
 * other because there is nothing to disagree about (ADR 0004).
 *
 * `unpushed` is null for *cannot say yet*: the product's reference index is
 * still scanning, so this todo's commits cannot be attributed. A card that
 * cannot say has not left — unknown is not clean.
 *
 * Six hours alone, on every product. A product with a live demo cadence
 * held its Done cards to its decks instead (AFK-340, AFK-382) until AFK-1955
 * retired the cadence.
 */
export function hasLeftDone(
  closedAt: string | null,
  unpushed: number | null,
  now: number,
): boolean {
  if (!closedAt) return false;
  if (unpushed === null || unpushed > 0) return false;
  return now - Date.parse(closedAt) >= DONE_HOLD_MS;
}

/**
 * The rule a product's Done cards leave by, so the sweep that persists the
 * answer and the endpoint that draws the frame cannot disagree (ADR 0004):
 * the six-hour one, on every product since AFK-1955 retired the demo
 * cadence's own (`hasLeftDoneByDemo`).
 */
export function doneLeaveRule(now: number): (closedAt: string | null, unpushed: number | null) => boolean {
  return (closedAt, unpushed) => hasLeftDone(closedAt, unpushed, now);
}

/* ---------- the mark ---------- */

/**
 * Put a todo on Activity.
 *
 * One press reaches this: **Start**, which runs a Do session on the todo. The
 * mark means *in flight* — a human has this todo moving — and it holds until
 * the todo's Done card leaves, the todo is reopened, or it is taken off.
 *
 * A live Do is always on the board (AFK-453), so two more ways in keep it
 * there: a Do reopening its own todo with `close_todo`, which would otherwise
 * drop it to the backlog under the session working it, and a human's message
 * resuming a Do whose open todo had come off.
 */
export async function putOnActivity(by: TodoActor | null, todoId: string): Promise<ListedTodo | null> {
  return await setTodoOnActivity(by, todoId, true);
}

/**
 * Take a todo off Activity: clear the mark.
 *
 * Deliberately does not touch a live session. `end_session({ stop: true })`
 * clears the mark and then ends the session as it always did, and the `⋯`
 * offers it only on a parked card, with nothing live to tell.
 *
 * `by` is who acted, as the todo's history records the stop (AFK-5677): the
 * person on the `⋯`, or the Do told to stop. `person` is whose stop it is.
 *
 * `stop: false` is End it in the Inbox (AFK-5675): the todo comes off with
 * no stop, keeps its place, and the sweep starts a fresh Do at its turn.
 */
export async function takeOffActivity(
  by: TodoActor | null,
  todoId: string,
  person: Actor | null = null,
  { stop = true }: { stop?: boolean } = {},
): Promise<ListedTodo | null> {
  // The person who took it off holds it (AFK-1271), where a person did.
  return await setTodoOnActivity(by, todoId, false, person, stop);
}

/* ---------- what a Done card is holding ---------- */

/** This todo's own unpushed commits, and which repos hold them. */
export interface UnpushedWork {
  count: number;
  repos: string[];
}

/**
 * Which of a todo's commits are still sitting in a checkout, per todo.
 *
 * The intersection nothing did before: the product's reference index knows
 * which commits name a ref, and each holding repo knows which of its commits
 * are ahead of its upstream. Neither alone can say whether *this todo's* work
 * is pushed — the repo's own count answers for every todo at once.
 *
 * `null` for every ref while the index is still scanning, which is a "cannot
 * say" and not a zero. Auto-pushing and PR-gated repos are out by construction
 * (`unpushedShasByRepo` excludes them): there is nothing there for a human to
 * push, so a card nagging about one would be nagging about nothing.
 */
export async function unpushedByTodo(
  product: Product,
  refs: string[],
  prefixes?: Awaited<ReturnType<typeof knownTodoPrefixes>>,
): Promise<Record<string, UnpushedWork | null>> {
  // A board of several products reads the prefixes once and hands them in (AFK-721).
  const { index, scan } = indexFor(product, prefixes ?? (await knownTodoPrefixes()));
  if (scan === "running") {
    return Object.fromEntries(refs.map((ref) => [ref, null]));
  }
  const held = await unpushedShasByRepo(product);
  return Object.fromEntries(
    refs.map((ref) => {
      const repos = new Set<string>();
      let count = 0;
      for (const commit of index.commits.get(ref) ?? []) {
        if (!held[commit.repo]?.has(commit.sha)) continue;
        count++;
        repos.add(commit.repo);
      }
      return [ref, { count, repos: [...repos] }];
    }),
  );
}

/* ---------- the sweep ---------- */

/**
 * Clear the mark on every Done card whose hold is up — afk's first thing
 * whose truth changes on a clock alone (ADR 0004).
 *
 * Grouped by product because both halves of the answer are per-product: one
 * reference index and one pass over the repos serve every card on that
 * product's board. A product that has gone away takes its cards with it —
 * there is nothing left to attribute their commits to, so they leave on the
 * six hours alone.

 */
export async function sweepDoneCards(now = Date.now()): Promise<string[]> {
  const closed = (await listTodosOnActivity()).filter((t) => t.state === "closed");
  if (closed.length === 0) return [];
  const byProduct = new Map<string, ListedTodo[]>();
  for (const todo of closed) {
    byProduct.set(todo.productId, [...(byProduct.get(todo.productId) ?? []), todo]);
  }
  const left: string[] = [];
  for (const [productId, todos] of byProduct) {
    const product = await getProduct(productId);
    const leaves = doneLeaveRule(now);
    const unpushed = product
      ? await unpushedByTodo(product, todos.map((t) => t.ref))
      : {};
    for (const todo of todos) {
      const held = product ? (unpushed[todo.ref]?.count ?? null) : 0;
      if (!leaves(todo.closedAt, held)) continue;
      // Only the card as judged (AFK-654): the git scans above take seconds,
      // and a todo reopened — or reopened and started again — meanwhile is
      // not a Done card any more.
      if (await takeClosedOffActivity(BY_PLATFORM, todo.id, todo.closedAt)) left.push(todo.ref);
    }
  }
  return left;
}

/**
 * The sweep's clock, started from `instrumentation.ts` with the others, so
 * only a server that leads runs it. A git or gh failure is already a gap on
 * the index, and a card that could not be answered for simply holds until
 * the next tick, which is the safe direction and the one the design chose.
 */
export const doneCardsClock: ClockSpec = {
  name: "Done cards sweep",
  everyMs: SWEEP_MS,
  first: SWEEP_MS,
  tick: () => sweepDoneCards().then(() => undefined, () => undefined),
};

/* ---------- what the endpoint renders from ---------- */

/** Whether a session is one this instance can still stream, and what it says. */
export interface LiveOnTodo {
  id: string;
  status: SessionStatus;
  mode: StoredTodoMode;
  activity: string | null;
}

/**
 * When a card's current hold or placement began (AFK-573) — the sort key
 * inside its column, longest-in-it first. Done sorts elsewhere, because an
 * unpushed card must not sink under work that landed clean.
 *
 * - **Closed:** when it closed.
 * - **Live:** when it went on the board, so Building reads longest in flight
 *   first. Not the stage a Do last said: AFK-574 stops writing that.
 * - **Held, nothing live:** when anything last happened on it
 *   (`quietSince`), which is when its session went quiet and the hold
 *   began. Putting the park to its filer does not move the card (AFK-1177),
 *   so it is not when it entered.
 */
export function enteredAt(
  todo: ListedTodo,
  sessions: HarnessSession[],
  live: boolean,
  lastEventAt: Record<string, string>,
): string {
  if (todo.state === "closed") return todo.closedAt ?? todo.onActivityAt ?? todo.createdAt;
  if (live) return todo.onActivityAt ?? todo.createdAt;
  return quietSince(todo, sessions, lastEventAt);
}

/**
 * How long a parked card has been quiet: when anything last happened on this
 * todo, from the newest event across its sessions.
 *
 * The honest reading is *when anything last happened here*, which is what the
 * card claims — and it survives a restart correctly, because the events stop
 * when the server writing them died. A todo whose sessions have written
 * nothing (or which has none) falls back to when it was put on the board.
 */
export function quietSince(
  todo: ListedTodo,
  sessions: HarnessSession[],
  lastEventAt: Record<string, string>,
): string {
  let newest: string | null = null;
  for (const session of sessions) {
    const at = lastEventAt[session.id];
    if (at && (!newest || at > newest)) newest = at;
  }
  return newest ?? todo.onActivityAt ?? todo.createdAt;
}

/** How many of these sessions this instance can still stream. */
export function countLive(sessions: { status: SessionStatus }[]): number {
  return sessions.filter((s) => isLiveStatus(s.status)).length;
}
