import { NextResponse } from "next/server";
import { untoldDoMessageSenders } from "@/lib/store/bound/do-messages";
import { knownTodoPrefixes } from "@/lib/store/bound/identity";
import { listTodosOnActivity, productsByIds } from "@/lib/store/bound/products";
import { lastEventAtBySession, listSessionsOnTodos, sessionsEndedBy } from "@/lib/store/bound/sessions";
import { retryCandidate, retryComingFrom, startBackingOff } from "@/lib/start-failure";
import { retryHolds } from "@/lib/ready-sweep";
import { verifyStartFailed } from "@/lib/verify-words";
import {
  cardState,
  columnFor,
  enteredAt,
  doneLeaveRule,
  owesAnswersFor,
  quietSince,
  runningCount,
  unpushedByTodo,
  waitChainsFor,
  withRequests,
  type UnpushedWork,
} from "@/lib/activity";
import { todoReadingsFor } from "@/lib/todo-maps";
import { sharedQueuedLinesInStages } from "@/lib/queued-lines";
import { queuedLead } from "@/lib/answers-queued";
import { waitsOnItsOwnEnd } from "@/lib/session-reach";
import { liveSessions } from "@/lib/live-sessions";
import { askeesOf } from "@/lib/deferred-questions";
import { listAllOpenDeferredQuestions } from "@/lib/store/bound/deferred-questions";
import type { Actor } from "@/lib/domain/jobs";
import type { Product } from "@/lib/domain/products";
import { ACTIVITY_LEAN_CARDS, type ActivityBoard, type ActivityBoardOnWire, type ActivityTodoCard, type UpNext } from "@/lib/domain/route-contracts";
import type { HarnessSession } from "@/lib/domain/sessions";
import type { Todo, ListedTodo } from "@/lib/domain/todos";
import { cardOnWire } from "@/lib/activity-wire";
import { askOf, capColumns } from "@/lib/activity-columns";
import { readRoute, remember } from "@/lib/read-memo";
import { hasOwnSight, sightFrom } from "@/lib/sight-header";
import { spawnsWithin } from "@/lib/spawn-holds";
import { stallThresholdMs } from "@/lib/stall-log";
import { inLineOrder } from "@/lib/activity-order";
import { landingsOnBoard } from "@/lib/landing-read";
import { seesProduct, type Sight } from "@/lib/sight";
import { chainFor, needRefsFor, readingFor, todoRowsFor, waitWords } from "@/lib/ref-sight";
import { freshenSchedule, isScheduleUnread, keptScheduleWithin, ScheduleUnread, UP_NEXT_COLD_WAIT_MS } from "@/lib/schedule-kept";
import { FAILED_HEADER } from "@/lib/route-timings";
import { liveTodoSessions, slotDos } from "@/lib/ready";
import { upNextOf } from "@/lib/up-next";

/**
 * Activity: what is in flight — every todo a human pressed Start on, across
 * every product — and, ahead of it, Up next: the head of the order, which
 * has never started (AFK-3593, `upNextOf`). Explorations were on it beside the todos (ADR 0013) until
 * AFK-216 took them off; they are on their product's or client's Explorations.
 *
 * One poll carries everything a card and its pane draw — attachments and
 * filed-by included — but the todo's words: a card carries no body or
 * acceptance (AFK-724), and opening one reads `/api/todos/[id]`, which a
 * hover has usually already read. The per-todo maps are the same helper the
 * product page's Todos tab uses.
 *
 * Deliberately its own route rather than a field on `/api/status`: the chrome
 * polls that one on every page, and folding Activity in would put this payload
 * behind every surface in the app to serve the one that reads it.
 *
 * It applies the departure rules and declines to draw what has already left,
 * so the board is exact as it is worked out. While only the line moves it
 * is a settle (`ACTIVITY_SETTLE_MS`) behind at most while a tab watches,
 * and a look that comes later within the memo's net (`MEMO_KEEP_MS`) may
 * draw a board up to that old, nudged once the recompute behind it lands.
 * The sweep keeps the row correct within five minutes (ADR 0004).
 */
export const dynamic = "force-dynamic";

/** Whether the request asks for lean cards (`ACTIVITY_LEAN`), as this release's page does; a bare GET answers them whole. */
const asksLean = (req: Request | undefined) => req !== undefined && new URL(req.url).searchParams.get("cards") === ACTIVITY_LEAN_CARDS;

/**
 * How long Activity's whole board stands while only the line has moved,
 * before it is worked out again behind the looks it answers (AFK-12538):
 * the Inbox's settle, so a watching tab draws a board a settle old at most
 * and is nudged once the new one differs. A look that comes later within the
 * memo's net (`MEMO_KEEP_MS`) may draw one up to that old, nudged once the
 * recompute behind it lands, and a person's press since reads it afresh.
 */
export const ACTIVITY_SETTLE_MS = 5_000;

/**
 * The whole board, every card in the line's order, worked out once under one
 * key whatever a look asks beside it (AFK-11914): the scope, a widened column
 * and a `?todo=` card are cut from it per look (`boardFor`), so no ask
 * recomputes the cards, nor the departure rules' git reads behind them. Kept
 * as JSON reads it back, as the memo kept the route's answer before.
 *
 * It settles (AFK-12538): within the memo's net, a look while only the line
 * has moved is answered from the last board, and one recompute runs behind
 * it from `ACTIVITY_SETTLE_MS` after that board began, nudging where the
 * board changed. Its two halves are remembered apart inside it, so a
 * refresh of the kept schedule, which only Up next reads, works out Up next
 * alone, and a move only the cards read leaves Up next standing.
 */
async function wholeBoard(): Promise<ActivityBoard> {
  return await remember(
    "activity board",
    async () => {
      const [{ running, cards, products }, upNext] = await Promise.all([remember("activity cards", readCards), remember("activity up next", readUpNext)]);
      return JSON.parse(JSON.stringify({ running, cards, products, upNext })) as ActivityBoard;
    },
    {
      sizeOf: (b) => b.cards.length,
      settleMs: ACTIVITY_SETTLE_MS,
      settlesToNet: true,
      // The recompute behind a settled board nudges only where the board a tab draws moved.
      changed: (before, after) => JSON.stringify(before) !== JSON.stringify(after),
    },
  );
}

/** The board's cards in the line's order, the running count and the filter's products: everything but Up next. */
async function readCards(): Promise<Omit<ActivityBoard, "upNext">> {
  const now = Date.now();
  const onBoard = await listTodosOnActivity();
  // Not awaited here: the cards' reads that need no product start beside it (AFK-2869).
  const products = (async () => productsByIds(onBoard.map((t) => t.productId)))();
  // Never left unhandled where no card awaits it: a failure fails the route wherever one does.
  products.catch(() => {});
  const productOf = async (id: string): Promise<Product | null> => (await products).get(id) ?? null;
  // Sorted here, before the memo keeps them: a look never sorts the kept cards in place.
  const [made, askees] = await Promise.all([todoCardsFor(onBoard, productOf, now), askeesOn(onBoard)]);
  const cards = withAskees(made, askees, onBoard).sort(inLineOrder);
  return {
    running: runningCount(
      cards,
      new Set(liveSessions.listLive().filter((s) => s.wokenByRoute).map((s) => s.id)),
    ),
    cards,
    products: await productsOn(cards, productOf),
  };
}

/** Up next: the head of the kept schedule's orders (AFK-5094, AFK-3593), or why it can't be drawn yet. */
async function readUpNext(): Promise<UpNext> {
  try {
    const [kept, live] = await Promise.all([keptScheduleWithin(UP_NEXT_COLD_WAIT_MS), liveTodoSessions(liveSessions.listLive())]);
    if (!kept) return { cards: [], cells: {}, reading: true };
    // A failed cell's products are read again at the kept reading's retry, not the cell's own bucket (AFK-11787).
    const read = await upNextOf(kept.orders, slotDos(live), kept.orders.at, kept.schedules).catch((e: unknown) => {
      throw isScheduleUnread(e) && kept.retryAt !== undefined ? new ScheduleUnread(e.cause, kept.retryAt) : e;
    });
    return { ...read, age: kept.age };
  } catch (e) {
    // The board still answers with its cards, and Up next says it couldn't be read and when afk reads it again (AFK-8807),
    // never a time already past (AFK-11787).
    if (isScheduleUnread(e)) return { cards: [], cells: {}, unread: true, retryAt: new Date(Math.max(e.retryAt, Date.now())).toISOString() };
    throw e;
  }
}

/**
 * One look's answer, cut from the whole board: to what its person may see
 * (AFK-1039), then, where it asks for capped columns, to its scope and each
 * column's limit (AFK-11914), so every figure counts only cards its person
 * sees, and lean where it asks so (AFK-8801).
 */
const memoised = readRoute(async (req?: Request) => {
  const whole = await wholeBoard();
  const seen = req && hasOwnSight(req) ? await activityFor(whole, sightFrom(req)) : whole;
  const ask = req ? askOf(new URL(req.url)) : null;
  const board = ask ? capColumns(seen, ask) : seen;
  const sent: ActivityBoard | ActivityBoardOnWire = asksLean(req) ? { ...board, cards: board.cards.map(cardOnWire) } : board;
  // Counted toward Q5 as a 5xx would be, so the failure stays seen (AFK-8807, as Metrics' AFK-8041).
  return NextResponse.json(sent, board.upNext?.unread ? { headers: { [FAILED_HEADER]: "unread" } } : undefined);
  // Remembered per URL and, for a person whose sight is their own, per person, since the cut is theirs.
}, { memo: true, perPerson: true });

/** The kept schedule freshened outside the memo, so a memoised answer never holds the page behind a write (AFK-5094). */
export async function GET(...args: Parameters<typeof memoised>): Promise<Response> {
  void freshenSchedule();
  return await memoised(...args);
}

/** Activity as one person may see it (AFK-1039): the cards of the products they read, and the count beside them. */
async function activityFor(board: ActivityBoard, sight: Sight): Promise<ActivityBoard> {
  // And each card says nothing of another product's work it names, its wait included (AFK-1131).
  const seen = board.cards.filter((c) => seesProduct(sight, c.product.id));
  const cut = await todoRowsFor(seen, sight, readingFor);
  const cards = cut.map((c, i) => {
    const chain = chainFor(c.chain, sight);
    const words = waitWords(seen[i].todo.waitOn, c.todo.waitOn);
    // The needs holding it named only where the reader sees their product, by the uncut card's own needs (AFK-14634).
    const heldBy = c.queued?.heldBy && needRefsFor(c.queued.heldBy, seen[i].needs.needs, (id) => seesProduct(sight, id));
    const queued = c.queued && { ...c.queued, ...(heldBy ? { heldBy } : {}), ...(words ? { lead: c.queued.lead.replaceAll(words[0], words[1]) } : {}) };
    return { ...c, chain, queued };
  });
  return {
    running: runningCount(cards, new Set(liveSessions.listLive().filter((s) => s.wokenByRoute).map((s) => s.id))),
    cards,
    products: board.products.filter((p) => seesProduct(sight, p.id)),
    ...(board.upNext && {
      upNext: {
        // Every field passes but the cards and cells of products the reader can't see: whether it is still being read, couldn't be, and its age (AFK-8807).
        ...board.upNext,
        // An item another product's epic holds is named by neither ref nor title where the reader can't see that product (AFK-1131).
        cards: board.upNext.cards
          .filter((c) => seesProduct(sight, c.product.id))
          .map((c) => (c.item.epic && !seesProduct(sight, c.item.epic.productId) ? { ...c, item: { key: "epic", kind: "epic" as const, ref: null, title: "An epic", epic: null } } : c)),
        cells: Object.fromEntries(Object.entries(board.upNext.cells).filter(([id]) => seesProduct(sight, id))),
      },
    }),
  };
}

function groupByProduct(todos: ListedTodo[]): Map<string, ListedTodo[]> {
  const byProduct = new Map<string, ListedTodo[]>();
  for (const todo of todos) {
    byProduct.set(todo.productId, [...(byProduct.get(todo.productId) ?? []), todo]);
  }
  return byProduct;
}

/**
 * How many products' Done cards are judged at once (AFK-2869, AFK-8989).
 * What it protects is the server's thread: each product's step starts a
 * `git rev-list` for each repo and an index refresh, each spawn holding the
 * thread about `SPAWN_HOLD_MS`, and the store's dispatcher bounds no one
 * request's statements. So as many products as keep their spawns, one after
 * another, within the stall log's line: three of afk's two repos at 500 ms.
 */
const productsAtOnce = (groups: [string, ListedTodo[]][], repos: (id: string) => number) =>
  spawnsWithin(stallThresholdMs(), 1 + Math.max(0, ...groups.map(([id]) => repos(id))));

/**
 * Which cards are still here, decided per product by its own departure rule
 * and its repos, and each Done card's unpushed count. Products are judged a
 * few at a time, each's departure rule beside its repos' read.
 */
async function staysOn(
  onBoard: ListedTodo[],
  productOf: (id: string) => Promise<Product | null>,
  prefixes: ReturnType<typeof knownTodoPrefixes>,
  now: number,
): Promise<{ here: Set<string>; unpushed: Record<string, UnpushedWork | null> }> {
  const here = new Set<string>();
  const unpushed: Record<string, UnpushedWork | null> = {};
  const groups = [...groupByProduct(onBoard)];
  // Each product's repos, read before the batches are cut: productOf is the route's own read of the cards' products.
  const reposOf = new Map((await Promise.all(groups.map(async ([id]) => [id, (await productOf(id))?.repos.length ?? 0] as const))));
  const judge = async ([productId, todos]: [string, ListedTodo[]]) => {
    const product = await productOf(productId);
    if (!product) return;
    const closed = todos.filter((t) => t.state === "closed");
    // A Done card's unpushed count is this todo's own commits, and only Done
    // cards have one: an open card is not being nagged about anything.
    const held = closed.length ? await prefixes.then((p) => unpushedByTodo(product, closed.map((t) => t.ref), p)) : {};
    // The sweep's own rule, so the frame never drops a card the row still holds.
    const leaves = doneLeaveRule(now);
    Object.assign(unpushed, held);
    for (const todo of todos) {
      if (todo.state !== "closed" || !leaves(todo.closedAt, unpushed[todo.ref]?.count ?? null)) here.add(todo.id);
    }
  };
  for (let i = 0; i < groups.length; ) {
    const n = productsAtOnce(groups.slice(i), (id) => reposOf.get(id) ?? 0);
    await Promise.all(groups.slice(i, i + n).map(judge));
    i += n;
  }
  return { here, unpushed };
}

/** The cards' products, by id. */
async function productsOf(
  todos: ListedTodo[],
  productOf: (id: string) => Promise<Product | null>,
): Promise<Map<string, Product>> {
  const known = new Map<string, Product>();
  for (const id of new Set(todos.map((t) => t.productId))) {
    const product = await productOf(id);
    if (product) known.set(id, product);
  }
  return known;
}

/**
 * Every todo carrying the mark that has not left Done, as its card.
 *
 * Which cards are still here is decided per product, by its own departure
 * rule and its repos; everything else is read once for the whole board
 * (AFK-721): the cards' sessions in one read, liveness from the manager's
 * map, and each per-todo map over every card at once.
 */
async function todoCardsFor(
  onBoard: ListedTodo[],
  productOf: (id: string) => Promise<Product | null>,
  now: number,
): Promise<ActivityTodoCard[]> {
  if (onBoard.length === 0) return [];
  // Every read below starts at once, over every card the mark still holds, and
  // each waits only on what it reads (AFK-2869): the Done cards that have left
  // are dropped after, at the cost of their rows, never of a statement.
  const prefixes = (async () => knownTodoPrefixes())();
  // Awaited only where a product has a Done card: a failure fails the route there, and is never left unhandled.
  prefixes.catch(() => {});
  // Which waits are over (AFK-2787), and what holds each queued card, its platform-wide holds read once
  // for them all (AFK-722): the queued lines a parked Do's stored cards share (AFK-2957).
  // A card a need holds has its chain run from that need, as soon as the held cards are known (AFK-3341).
  const { held: heldNow, lines: rests } = sharedQueuedLinesInStages();
  const [stays, rows, readings, chains, owesAll, senders, landings, { due, held: heldBy }] = await Promise.all([
    staysOn(onBoard, productOf, prefixes, now),
    listSessionsOnTodos(onBoard.map((t) => t.id)),
    todoReadingsFor(onBoard),
    // Where each chain ending at a request stands, read once for the cards (AFK-14299).
    heldNow.then((held) => waitChainsFor(onBoard, new Set(held.keys()))).then(withRequests),
    owesAnswersFor(onBoard),
    // And a Do asleep on its own landing or Verify, whose card leads with them (AFK-5119).
    untoldDoMessageSenders(onBoard.filter((t) => t.waitMetAt || waitsOnItsOwnEnd(t)).map((t) => t.id)),
    // Each card's landing, its place and its repo's week read for them all (AFK-2291).
    productsOf(onBoard, productOf).then((known) => landingsOnBoard(onBoard, (id) => known.get(id) ?? null, now)),
    rests,
  ]);
  const { unpushed } = stays;
  const here = onBoard.filter((t) => stays.here.has(t.id));
  if (here.length === 0) return [];
  const sessionsByTodo = new Map<string, HarnessSession[]>();
  for (const row of rows) {
    sessionsByTodo.set(row.attachId, [...(sessionsByTodo.get(row.attachId) ?? []), row]);
  }
  // Asked only of the sessions on open cards with nothing live — the ones
  // whose hold began when they went quiet: one backward seek per session,
  // all in one statement.
  const parked = here.filter((todo) => !readings[todo.ref].session && todo.state === "open");
  // Which failed starts the retry pass brings back (AFK-4313), by its own
  // predicate: who ended each such card's newest Do, read in one statement
  // and only for the few with a failed start and no resume handle.
  const newestDoOf = (todo: ListedTodo) => (sessionsByTodo.get(todo.id) ?? []).filter((s) => (s.mode ?? "do") === "do").at(-1) ?? null;
  const retryDos = here.flatMap((todo) => {
    const newest = retryCandidate(todo) ? newestDoOf(todo) : null;
    return newest && !newest.cliSessionId ? [newest.id] : [];
  });
  const [lastEventAt, reasons, endedBy] = await Promise.all([
    lastEventAtBySession(parked.flatMap((todo) => sessionsByTodo.get(todo.id) ?? []).map((s) => s.id)),
    rests.then((r) => r.reasons),
    sessionsEndedBy(retryDos),
  ]);
  const retryComes = (todo: ListedTodo) => {
    const newest = newestDoOf(todo);
    return !!newest && retryComingFrom(todo, newest, endedBy[newest.id]);
  };
  // What holds each retry already due (AFK-5468), read only where one is.
  const dueRetries = here.filter((todo) => todo.startFailedAt && !startBackingOff(todo, now) && retryComes(todo));
  // And each queued Verify round's after a failed start (AFK-4781), read as a Verify's.
  const dueVerifies = here.filter((todo) => {
    const verify = readings[todo.ref].verify;
    return verifyStartFailed(todo, verify) && !startBackingOff(verify!, now);
  });
  const holdOf = dueRetries.length + dueVerifies.length > 0 ? retryHolds(undefined, now) : null;
  const [retryHeld, verifyHeld] = await Promise.all([
    Promise.all(dueRetries.map(async (todo) => [todo.id, await holdOf!(todo)] as const)).then((held) => new Map(held)),
    Promise.all(dueVerifies.map(async (todo) => [todo.id, await holdOf!(todo, "verify")] as const)).then((held) => new Map(held)),
  ]);

  const cards: ActivityTodoCard[] = [];
  for (const todo of here) {
    const product = (await productOf(todo.productId))!;
    const sessions = sessionsByTodo.get(todo.id) ?? [];
    const reading = readings[todo.ref];
    const session = reading.session;
    const owes = owesAll.has(todo.id);
    const isDue = due.has(todo.id);
    const needs = heldBy.get(todo.id);
    const column = columnFor(todo, session, chains.get(todo.id) ?? null, owes, isDue, Boolean(needs));
    const state = cardState(todo, session, reading.verify);
    const held = todo.state === "closed" ? (unpushed[todo.ref] ?? null) : null;
    cards.push({
      kind: "todo",
      todo,
      product: { id: product.id, name: product.name },
      column,
      state,
      ...reading,
      enteredAt: enteredAt(todo, sessions, session !== null, lastEventAt),
      // Only a card with nothing live on it: a `finished` session that has
      // been read also draws as `parked` (AFK-266), and "nothing running
      // for 5h" would be both a lie and measured off the wrong clock —
      // `lastEventAt` is asked only of the sessions on cards that are
      // genuinely parked.
      quietSince:
        state === "parked" && !session ? quietSince(todo, sessions, lastEventAt) : null,
      unpushed: held,
      chain: chains.get(todo.id) ?? null,
      landing: landings.get(todo.id) ?? null,
      retryComing: retryComes(todo),
      retryHeld: retryHeld.get(todo.id) ?? null,
      verifyHeld: verifyHeld.get(todo.id) ?? null,
      ...(todo.state === "open" && !session && waitsOnItsOwnEnd(todo) && senders.has(todo.id) ? { savedFrom: senders.get(todo.id) } : {}),
      // Its wait over and nothing live (AFK-775). Answers owed (AFK-626)
      // stamp the wait met, so they are one of these.
      // Or held by a need instead (AFK-2787), which its line names in place of a slot.
      queued:
        todo.state === "open" && !session && needs
          ? { lead: queuedLead(todo, owes, now, senders.get(todo.id)), reason: "", heldBy: needs }
          : todo.state === "open" && !session && isDue
            ? { lead: queuedLead(todo, owes, now, senders.get(todo.id)), reason: reasons.get(todo.id)! }
            : null,
    });
  }
  return cards;
}

/**
 * Todo id → the person its oldest stored question naming anyone is for
 * (AFK-13950), among the cards: a Do's questions are its todo's. A batch
 * names one person, so a question held behind its batch's head names
 * whom the head does.
 */
async function askeesOn(onBoard: ListedTodo[]): Promise<Map<string, Actor>> {
  const ids = new Set(onBoard.map((t) => t.id));
  return await askeesOf((await listAllOpenDeferredQuestions()).filter((q) => q.todoId !== null && ids.has(q.todoId)), (q) => q.todoId);
}

/**
 * Each card with the person its questions wait on, where one names anyone
 * (AFK-13950), and a chain ending at a stored question or a sitting with
 * the person that todo's questions name in its owner's place (AFK-13961).
 */
function withAskees(cards: ActivityTodoCard[], askees: Map<string, Actor>, onBoard: ListedTodo[]): ActivityTodoCard[] {
  const idOf = new Map(onBoard.map((t) => [t.ref, t.id]));
  return cards.map((card) => {
    const behind = card.chain?.behind;
    const behindAskee = behind && behind.whom !== undefined ? askees.get(idOf.get(behind.ref) ?? "") : undefined;
    const chained = behindAskee ? { ...card, chain: { ...card.chain!, behind: { ...behind!, whom: behindAskee } } } : card;
    return askees.has(card.todo.id) ? { ...chained, askee: askees.get(card.todo.id)! } : chained;
  });
}

/** The filter's rows: every product with a card on the board, with its client. */
async function productsOn(
  cards: ActivityTodoCard[],
  productOf: (id: string) => Promise<Product | null>,
): Promise<ActivityBoard["products"]> {
  const rows = new Map<string, ActivityBoard["products"][number]>();
  for (const card of cards) {
    const product = await productOf(card.product.id);
    if (!product) continue;
    const row = rows.get(product.id) ?? {
      id: product.id,
      name: product.name,
      clientId: product.clientId,
      count: 0,
    };
    row.count += 1;
    rows.set(product.id, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}
