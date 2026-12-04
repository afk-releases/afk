import { addWeeks, dayKey, dayOfKey, weekStart } from "./board-calendar";
import { KIND_SPEND } from "./verify-rounds";
import { DO_EVENT_TYPES, type DoEnd, type DoEvent } from "./store/measures";
import { ASK_WALLS, isAskWall } from "./walls";
import { RESTS_RECORDED_FROM, ROUTING_RECORDED_FROM } from "./metrics-recorded";
import { startToCloseMs } from "./line-speed";
import { subtract, total, union, waitsOf, type Span, type Wait } from "./do-waits";
import { buildSpeed } from "./metrics-speed";
import { codeHealthOf } from "./metrics-code-health";
import { timePart } from "./request-note";
import { type Asks, type AsksWeek, type LongestWaitRow, type MetricsScreen, type MetricsWeek, type Flow, type FlowWeek, type Overhead, type UnitCost, type VerifyMetrics, type WithoutYouProductRow, type WithoutYouWeek } from "./domain/chrome-status";
import { TODO_KINDS } from "./domain/todos";
import type { MetricsScreenDeps } from "./metrics-screen-types";
export type { MetricsScreenDeps } from "./metrics-screen-types";

/** The tools whose card is a question rather than a permission. */
const QUESTION_TOOLS = new Set(["mcp__harness__ask_questions", "AskUserQuestion"]);

/**
 * The questions on the question cards among `cards`: what came to you. Read
 * from the card, the event that shows a question reached you, never from
 * `origin_forwarded`, which is written before routing tries a role that may
 * then answer it (AFK-509).
 */
function questionsOn(cards: DoEvent[]): number {
  return cards.filter((e) => QUESTION_TOOLS.has(e.toolName ?? "")).reduce((n, e) => n + (e.questions ?? 0), 0);
}

/**
 * `rows` by the week of `bounds` each one's time falls in, in their order,
 * each time read once: a look at All sorts thousands of rows into six
 * weeks, and a filter a week read each row's time six times (AFK-12250).
 */
function byWeek<T>(rows: readonly T[], at: (row: T) => string | null, bounds: readonly (readonly [number, number])[]): T[][] {
  const weeks = bounds.map((): T[] => []);
  for (const r of rows) {
    const iso = at(r);
    if (!iso) continue;
    const t = Date.parse(iso);
    const i = bounds.findIndex(([a, b]) => t >= a && t < b);
    if (i >= 0) weeks[i].push(r);
  }
  return weeks;
}

/** Whether `e` can open a wait on you (`waitsOf`): a card, or a `needs_you` rest. */
const opensWait = (e: DoEvent) => e.type === "permission_request" || (e.type === "rest" && e.state === "needs_you");

/** How far before the six weeks to look for a wait that was already open when they began. */
const WAIT_LOOKBACK_DAYS = 14;

const LONGEST_WAITS = 5;
const WEEKS = 6;

// The installation's weeks (AFK-2761), in every section.
const monday = (d: Date) => weekStart(d);
const mondayKey = (d: Date) => dayKey(d);

/** A `YYYY-MM-DD` the route was given, as the installation's Monday of that day, or null when it names no day. */
function parseMonday(key: string | null | undefined): Date | null {
  const d = dayOfKey(key);
  return d && monday(d);
}

const clip = (spans: Span[], from: number, to: number): Span[] =>
  spans.map(([a, b]): Span => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);

/** Asked and stuck time inside `[from, to)`, per session unioned so an overlapping card and rest count once, and asked wins. */
function waitingIn(waits: Wait[], from: number, to: number): { asked: number; stuck: number } {
  const bySession = new Map<string, Wait[]>();
  for (const w of waits) {
    const list = bySession.get(w.sessionId);
    if (list) list.push(w);
    else bySession.set(w.sessionId, [w]);
  }
  let asked = 0;
  let stuck = 0;
  for (const list of bySession.values()) {
    const a = union(
      clip(
        list.filter((w) => w.asked).map((w) => [...w.span] as Span),
        from,
        to,
      ),
    );
    const s = union(
      clip(
        list.filter((w) => !w.asked).map((w) => [...w.span] as Span),
        from,
        to,
      ),
    );
    asked += total(a);
    stuck += total(subtract(s, a));
  }
  return { asked, stuck };
}

/**
 * Whether a Do session finished without you (Metrics' *hands-off*): it ended
 * rather than erred, with at most one `user_input` (the opening prompt) and
 * no card at all. A revive by the platform is a platform message, never
 * `user_input`. `events` must hold every `user_input` and
 * `permission_request` of the sessions asked about; Overview's This week
 * reads the same rule (AFK-979).
 */
export function handsOffBy(events: Pick<DoEvent, "sessionId" | "type">[]): (end: Pick<DoEnd, "sessionId" | "status">) => boolean {
  const typed = new Map<string, number>();
  const carded = new Set<string>();
  for (const e of events) {
    if (e.type === "user_input") typed.set(e.sessionId, (typed.get(e.sessionId) ?? 0) + 1);
    if (e.type === "permission_request") carded.add(e.sessionId);
  }
  return (e) => e.status === "ended" && (typed.get(e.sessionId) ?? 0) <= 1 && !carded.has(e.sessionId);
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * *Flow* (AFK-501): what was filed and closed in each of the six weeks, and
 * how long a todo closed *done* took from filed to closed, split at its
 * first Do session into waiting to start and working. Only a todo that had
 * a Do counts toward the medians, and each median is taken on its own, so
 * waiting and working need not add up to lead time.
 */
async function flowOf(
  deps: MetricsScreenDeps,
  opts: {
    mondays: Date[];
    current: Date;
    bounds: (readonly [number, number])[];
    from: Date;
    to: Date;
    inScope: (r: { productId: string }) => boolean;
    productIds: string[] | null;
  },
): Promise<Flow> {
  const { mondays, current, bounds, from, to, inScope, productIds } = opts;
  const [a, b] = [from.toISOString(), to.toISOString()];
  const filed = (await deps.filedTodosBetween(a, b)).filter(inScope);
  const wontDo = (await deps.wontDoTodosBetween(a, b)).filter(inScope);
  const done = (await deps.doneTodosBetween(a, b)).filter(inScope);
  const firstDo = await deps.firstDoAtFor(done.map((t) => t.id));
  const filedIn = byWeek(filed, (t) => t.createdAt, bounds);
  const doneIn = byWeek(done, (t) => t.closedAt, bounds);
  const wontDoIn = byWeek(wontDo, (t) => t.closedAt, bounds);

  const weeks: FlowWeek[] = mondays.map((m, i) => {
    const led = doneIn[i].filter((t) => firstDo.has(t.id));
    const span = (x: string, y: string) => Math.max(0, Date.parse(y) - Date.parse(x));
    return {
      monday: mondayKey(m),
      current: m.getTime() === current.getTime(),
      filed: filedIn[i].length,
      done: doneIn[i].length,
      wontDo: wontDoIn[i].length,
      led: led.length,
      leadMs: median(led.map((t) => span(t.createdAt, t.closedAt))),
      waitingMs: median(led.map((t) => span(t.createdAt, firstDo.get(t.id)!))),
      // Speed's Start to close, by the module's definition (AFK-2373): kept
      // for a tab on the release before, which still draws it (2.5).
      workingMs: median(led.map((t) => startToCloseMs(firstDo.get(t.id)!, t.closedAt))),
    };
  });
  const openNow = productIds
    ? (await Promise.all(productIds.map((id) => deps.openTodoCount(id)))).reduce((a, b) => a + b, 0)
    : await deps.openTodoCount(null);
  return { weeks, openNow };
}

/**
 * *Asks* (AFK-464, Decided 8): each of the six weeks' asks filed (by wall),
 * closed done, and handed back. An ask handed back lost its hold, so the
 * store finds it by its stamp, and its wall stayed with it. Beside them,
 * each week's hand-overs (AFK-566): the questions that handed the user an
 * act, by wall.
 */
async function asksOf(
  deps: MetricsScreenDeps,
  opts: {
    mondays: Date[];
    current: Date;
    bounds: (readonly [number, number])[];
    from: Date;
    to: Date;
    inScope: (r: { productId: string }) => boolean;
  },
): Promise<Asks> {
  const { mondays, current, bounds, from, to, inScope } = opts;
  const asks = (await deps.asksBetween(from.toISOString(), to.toISOString())).filter(inScope);
  const inWeek = (iso: string | null, [ws, we]: readonly [number, number]) => {
    if (!iso) return false;
    const t = Date.parse(iso);
    return t >= ws && t < we;
  };
  const hands = (await deps.handEventsBetween(from.toISOString(), to.toISOString())).filter(inScope);
  // Who closed each won't-do ask: the user's are declines (AFK-864).
  const closers = await deps.todoClosers(asks.filter((t) => t.outcome === "wont_do").map((t) => t.id));
  const weeks: AsksWeek[] = mondays.map((m, i) => {
    const filed = asks.filter((t) => inWeek(t.createdAt, bounds[i]));
    // The hand-overs (AFK-566): put to the user, by wall.
    const put = hands.filter((h) => inWeek(h.at, bounds[i]));
    const handsByWall = Object.fromEntries(ASK_WALLS.map((w) => [w, 0])) as AsksWeek["handsByWall"];
    for (const h of put) if (isAskWall(h.wall)) handsByWall[h.wall] += 1;
    const byWall = Object.fromEntries([...ASK_WALLS, "none"].map((w) => [w, 0])) as AsksWeek["byWall"];
    for (const t of filed) byWall[t.askWorking?.wall ?? "none"] += 1;
    const back = asks.filter((t) => inWeek(t.handedBackAt, bounds[i]));
    const declined = asks.filter(
      (t) => t.hold === "ask" && t.outcome === "wont_do" && closers.get(t.id) === "user" && inWeek(t.closedAt, bounds[i]),
    );
    return {
      monday: mondayKey(m),
      current: m.getTime() === current.getTime(),
      filed: filed.length,
      byWall,
      done: asks.filter((t) => t.hold === "ask" && t.outcome === "done" && inWeek(t.closedAt, bounds[i])).length,
      handedBack: back.length,
      handedBackByYou: back.filter((t) => t.handedBackBy === "user").length,
      sentBack: asks.filter((t) => inWeek(t.sentBackAt, bounds[i])).length,
      declined: declined.length,
      handsPut: put.length,
      handsByWall,
    };
  });
  return { weeks };
}

/**
 * *Unit cost* (AFK-502): the median cost per done todo by kind over the six
 * weeks, and the shown week's overhead.
 *
 * A todo's cost is every spend row Spend puts on it, all time, eval runs
 * included, through the same `RESOLVED` attribution, so a todo costs the
 * same here as on Spend (settled with AFK-495). A session row carries no
 * `todo_id` and is placed through its `sessions` row (ADR 0039). One rollup
 * of the whole ledger by todo is a few thousand rows, read once.
 */
async function unitCostOf(
  deps: MetricsScreenDeps,
  opts: {
    bounds: (readonly [number, number])[];
    from: Date;
    to: Date;
    inScope: (r: { productId: string }) => boolean;
    productIds: string[] | null;
    /** At a client, the client: its own client-wide sessions count toward overhead (AFK-914). */
    clientId: string | null;
  },
): Promise<UnitCost> {
  const { bounds, from, to, inScope, productIds, clientId } = opts;
  const costOf = new Map<string, number>();
  for (const b of await deps.rollupSpend({ by: ["todo"] })) if (b.todoId) costOf.set(b.todoId, b.costUsd);

  // A done todo with no spend of its own was paid for on another todo, so it
  // is left out rather than counted at $0 (settled with AFK-495).
  const done = (await deps
    .doneTodosBetween(from.toISOString(), to.toISOString()))
    .filter((t) => inScope(t) && t.kind !== null && (costOf.get(t.id) ?? 0) > 0);
  const doneIn = byWeek(done, (t) => t.closedAt, bounds);
  const kinds = TODO_KINDS.map((kind) => {
    const perWeek = doneIn.map((week) => week.filter((t) => t.kind === kind).map((t) => costOf.get(t.id)!));
    return { kind, medians: perWeek.map(median), counts: perWeek.map((c) => c.length) };
  });

  const grouped = async (a: number, b: number) => {
    const parts = { sessionsUsd: 0, otherUsd: 0 };
    // One product narrows in the query; a client's products are cut from the
    // rollup by product, which is one statement however many it has. A
    // client's own work has no product (AFK-914): its rows are cut by
    // session, and a client-wide session is told by its row's attachment.
    const one = !clientId && productIds?.length === 1 ? productIds[0] : null;
    const all = await deps.rollupSpend({
      from: new Date(a).toISOString(),
      to: new Date(b).toISOString(),
      by: clientId ? ["kind", "product", "session"] : productIds && !one ? ["kind", "product"] : ["kind"],
      ...(one ? { productId: one } : {}),
    });
    const sessions = clientId
      ? await deps.sessionsByIds([...new Set(all.filter((r) => !r.productId && r.sessionId).map((r) => r.sessionId!))])
      : new Map<string, { altitude: string; attachId: string }>();
    const clientWide = (sessionId: string | null | undefined) => {
      const session = sessionId ? sessions.get(sessionId) : undefined;
      return session?.altitude === "client" && session.attachId === clientId;
    };
    const rows = all.filter(
      (r) =>
        !productIds ||
        one ||
        (r.productId != null ? productIds.includes(r.productId) : clientWide(r.sessionId)),
    );
    for (const r of rows) {
      if (r.kind === "todos" || r.kind === "explorations") parts.sessionsUsd += r.costUsd;
      else parts.otherUsd += r.costUsd;
    }
    return parts;
  };
  const [ws, we] = bounds[bounds.length - 1];
  const [ls, le] = bounds[bounds.length - 2];
  const last = await grouped(ls, le);
  const lastTotal = last.sessionsUsd + last.otherUsd;
  const overhead: Overhead = {
    ...await grouped(ws, we),
    lastWeekShare: lastTotal > 0 ? (lastTotal - last.sessionsUsd) / lastTotal : null,
  };
  return { kinds, overhead };
}

/**
 * *Verify* (AFK-1748), six weeks of a Do's Verify rounds, each counted in
 * the week it reached its verdict. A change is a todo's repo: its rounds
 * since its last pass, up to and including the next one. A done todo's
 * Verify cost is every spend row Spend puts on it under the `verify` job,
 * all time, read in the same whole-ledger rollup Unit cost reads by todo.
 */
async function verifyOf(
  deps: MetricsScreenDeps,
  opts: {
    mondays: Date[];
    current: Date;
    bounds: (readonly [number, number])[];
    from: Date;
    to: Date;
    inScope: (r: { productId: string }) => boolean;
  },
): Promise<VerifyMetrics> {
  const { mondays, current, bounds, from, to, inScope } = opts;
  const rounds = (await deps.verdictRoundsFor(from.toISOString(), to.toISOString())).filter(inScope);
  const weekOf = (iso: string) => {
    const t = Date.parse(iso);
    return bounds.findIndex(([a, b]) => t >= a && t < b);
  };
  // Each pass, with the rounds its change took since the pass before it.
  const passes: { week: number; rounds: number }[] = [];
  const since = new Map<string, number>();
  for (const r of rounds) {
    const key = `${r.todoId} ${r.repoName}`;
    const n = (since.get(key) ?? 0) + 1;
    if (r.state === "passed") {
      passes.push({ week: weekOf(r.endedAt), rounds: n });
      since.delete(key);
    } else since.set(key, n);
  }

  const verifyOfTodo = new Map<string, number>();
  for (const b of await deps.rollupSpend({ by: ["todo", "job"] }))
    if (b.todoId && b.job === KIND_SPEND.change.job) verifyOfTodo.set(b.todoId, b.costUsd);
  const done = (await deps.doneTodosBetween(from.toISOString(), to.toISOString())).filter(
    (t) => inScope(t) && (verifyOfTodo.get(t.id) ?? 0) > 0,
  );
  const roundsIn = byWeek(rounds, (r) => r.endedAt, bounds);
  const doneIn = byWeek(done, (t) => t.closedAt, bounds);

  return {
    weeks: mondays.map((m, i) => {
      const inWeek = roundsIn[i];
      const passed = passes.filter((p) => p.week === i);
      const costs = doneIn[i].map((t) => verifyOfTodo.get(t.id)!);
      return {
        monday: mondayKey(m),
        current: m.getTime() === current.getTime(),
        rounds: inWeek.length,
        sentBack: inWeek.filter((r) => r.state === "sent_back").length,
        passed: passed.length,
        passedRounds: passed.reduce((n, p) => n + p.rounds, 0),
        verifiedDone: costs.length,
        costMedianUsd: median(costs),
      };
    }),
  };
}

/** The week shown, Monday `picked` up to `to`. */
function shownWeek(picked: Date, to: Date, current: Date): MetricsWeek {
  return {
    monday: mondayKey(picked),
    startsAt: picked.toISOString(),
    endsAt: to.toISOString(),
    current: picked.getTime() === current.getTime(),
  };
}

/**
 * *Without you* (AFK-500): each of the six weeks' Do ends, hands-off, waits
 * on you and cards, the shown week's by product, and its longest waits.
 */
async function withoutYouOf(
  deps: MetricsScreenDeps,
  opts: {
    mondays: Date[];
    current: Date;
    bounds: (readonly [number, number])[];
    from: Date;
    to: Date;
    nowMs: number;
    inScope: (r: { productId: string }) => boolean;
    scope: { kind: "client" | "product" } | null;
  },
): Promise<MetricsScreen["withoutYou"]> {
  const { mondays, current, bounds, from, to, nowMs, inScope, scope } = opts;
  const weekOf = (iso: string) => {
    const t = Date.parse(iso);
    return bounds.findIndex(([a, b]) => t >= a && t < b);
  };

  /* ---- reads ---- */
  // A session belongs to the week its last end falls in, so its last end is
  // read whatever the week shown: one ending after it belongs to a later week.
  const ends = (await deps.doEndsSince(from.toISOString())).filter((e) => inScope(e) && weekOf(e.endedAt) >= 0);
  // From the earliest start among them, for hands-off, or two weeks before
  // the six for a wait already open when they began, whichever is earlier.
  const lookback = new Date(from.getTime() - WAIT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const since = ends.reduce((a, e) => (e.createdAt < a ? e.createdAt : a), lookback);
  const events = (await deps.doEventsBetween(DO_EVENT_TYPES, since, to.toISOString())).filter(inScope);

  /* ---- hands-off ---- */
  const handsOff = handsOffBy(events);

  const openUntil = Math.min(nowMs, to.getTime());
  // Only a session with a card or a `needs_you` rest can wait on you
  // (`waitsOf`), so only its events are read for waits: at All the rest are
  // tens of thousands (AFK-12250).
  const waiting = new Set(events.filter(opensWait).map((e) => e.sessionId));
  const theirs = events.filter((e) => waiting.has(e.sessionId));
  // Every todo a wait can be on, as it stands now, in one read (AFK-1989):
  // a read a wait had grown with the board.
  const todos = await deps.todosByIds([
    ...new Set(theirs.filter((e) => e.type === "rest" || e.type === "permission_request").map((e) => e.todoId)),
  ]);
  const waits = await waitsOf(theirs, openUntil, async (todoId) => {
    const todo = todos.get(todoId);
    return todo ? { closedAt: todo.closedAt, held: todo.restAt !== null || todo.waitOn !== null } : null;
  });
  // Each end's and event's week, worked out once: a look at All reads tens of thousands of events (AFK-3862).
  const endsIn = bounds.map((): typeof ends => []);
  for (const e of ends) endsIn[weekOf(e.endedAt)].push(e);
  const eventsIn = bounds.map((): typeof events => []);
  for (const e of events) {
    const w = weekOf(e.at);
    if (w >= 0) eventsIn[w].push(e);
  }
  const products = await deps.productsByIds([
    ...new Set([...endsIn[WEEKS - 1].map((e) => e.productId), ...[...todos.values()].map((t) => t.productId)]),
  ]);

  /* ---- the six weeks ---- */
  const weeks: WithoutYouWeek[] = mondays.map((m, i) => {
    const [ws, we] = bounds[i];
    const ended = endsIn[i];
    const inWeek = eventsIn[i];
    const cards = inWeek.filter((e) => e.type === "permission_request");
    const questionCards = cards.filter((e) => QUESTION_TOOLS.has(e.toolName ?? "")).length;
    const restsRecorded = we > RESTS_RECORDED_FROM.getTime();
    const routed = we > ROUTING_RECORDED_FROM.getTime();
    const waiting = restsRecorded ? waitingIn(waits, ws, Math.min(we, nowMs)) : null;
    return {
      monday: mondayKey(m),
      current: m.getTime() === current.getTime(),
      doEnded: ended.length,
      handsOff: ended.filter(handsOff).length,
      waitingMs: waiting ? waiting.asked + waiting.stuck : null,
      askedMs: waiting?.asked ?? null,
      stuckMs: waiting?.stuck ?? null,
      answered: routed ? inWeek.filter((e) => e.type === "origin_answered").length : null,
      cameToYou: routed ? questionsOn(cards) : null,
      cards: cards.length,
      questionCards,
      permissionCards: cards.length - questionCards,
    };
  });

  const [ws, we] = bounds[WEEKS - 1];
  const shown = weeks[WEEKS - 1];
  const weekEnd = Math.min(we, nowMs);

  /* ---- by product ---- */
  const byProduct: WithoutYouProductRow[] = [];
  if (scope?.kind !== "product") {
    const ids = new Set(endsIn[WEEKS - 1].map((e) => e.productId));
    for (const id of ids) {
      const mine = <T extends { productId: string }>(r: T) => r.productId === id;
      const ended = endsIn[WEEKS - 1].filter(mine);
      const waiting = shown.waitingMs === null ? null : waitingIn(waits.filter(mine), ws, weekEnd);
      byProduct.push({
        productId: id,
        name: products.get(id)?.name ?? "Unknown product",
        doEnded: ended.length,
        handsOff: ended.filter(handsOff).length,
        waitingMs: waiting ? waiting.asked + waiting.stuck : null,
        cameToYou:
          shown.cameToYou === null
            ? null
            : questionsOn(eventsIn[WEEKS - 1].filter((e) => mine(e) && e.type === "permission_request")),
      });
    }
    byProduct.sort((a, b) => b.doEnded - a.doEnded || a.name.localeCompare(b.name));
  }

  /* ---- longest waits ---- */
  const longestWaits: LongestWaitRow[] = [];
  if (shown.waitingMs !== null) {
    const byTodo = new Map<string, Wait[]>();
    for (const w of waits) {
      if (w.span[1] <= ws || w.span[0] >= weekEnd) continue;
      const list = byTodo.get(w.todoId);
      if (list) list.push(w);
      else byTodo.set(w.todoId, [w]);
    }
    const rows = [...byTodo.entries()].map(([todoId, list]) => ({
      todoId,
      list,
      ...waitingIn(list, ws, weekEnd),
    }));
    rows.sort((a, b) => b.asked + b.stuck - (a.asked + a.stuck));
    for (const r of rows) {
      if (longestWaits.length === LONGEST_WAITS) break;
      const todo = todos.get(r.todoId);
      if (!todo || r.asked + r.stuck === 0) continue;
      const latest = r.list.reduce((a, w) => (w.span[0] >= a.span[0] ? w : a));
      longestWaits.push({
        ref: todo.ref,
        title: todo.title,
        kind: todo.kind ?? null,
        hold: todo.hold ?? null,
        ...(todo.hold === "ask" && todo.clickOp ? { clickOp: true as const } : {}),
        milestone: todo.milestoneAt != null,
        product: products.get(todo.productId)?.name ?? "",
        href: deps.hrefs.todo(todo.productId, todo.ref),
        waitMs: r.asked + r.stuck,
        askedMs: r.asked,
        stuckMs: r.stuck,
        mostly: r.asked >= r.stuck ? "asked" : "stuck",
        waits: r.list.length,
        latest: latest.line,
      });
    }
  }

  return { weeks, byProduct, longestWaits };
}

export async function buildMetricsScreen(
  deps: MetricsScreenDeps,
  opts: {
    /** The week to show, by any day in it (`YYYY-MM-DD`); the week now running when absent or unknown. */
    week?: string | null;
    /**
     * The scope (AFK-830): a client's products together, or one product.
     * Every product when absent. At a client, its own client-wide sessions
     * count toward Unit cost's overhead too (AFK-914).
     */
    scope?: { kind: "client" | "product"; name: string; clientId?: string; productIds: string[] } | null;
    now?: string;
  } = {},
): Promise<MetricsScreen> {
  const now = new Date(opts.now ?? new Date().toISOString());
  const nowMs = now.getTime();
  const current = monday(now);
  const firstDo = await deps.firstDoAt();
  const floor = firstDo ? monday(new Date(firstDo)) : current;
  let picked = parseMonday(opts.week) ?? current;
  if (picked > current) picked = current;
  if (picked < floor) picked = floor;

  const scope = opts.scope ?? null;
  const productIds = scope?.productIds ?? null;
  const held = productIds && new Set(productIds);
  const inScope = (r: { productId: string }) => !held || held.has(r.productId);

  const mondays = Array.from({ length: WEEKS }, (_, i) => addWeeks(picked, i - (WEEKS - 1)));
  const from = mondays[0];
  const to = addWeeks(picked, 1);
  const bounds = mondays.map((m) => [m.getTime(), addWeeks(m, 1).getTime()] as const);

  // The sections together, each a part of the look (AFK-12250): each live
  // read runs once a look however many sections ask it (`keptBefore`), so
  // their statements overlap rather than wait on one another's.
  const [withoutYou, flow, speed, unitCost, verify, codeHealth, asks] = await Promise.all([
    timePart("without you", () => withoutYouOf(deps, { mondays, current, bounds, from, to, nowMs, inScope, scope })),
    timePart("flow", () => flowOf(deps, { mondays, current, bounds, from, to, inScope, productIds })),
    timePart("speed", () =>
      buildSpeed(deps, {
        mondays,
        current,
        productIds,
        productName: scope?.kind === "product" ? scope.name : null,
        now: nowMs,
      }),
    ),
    timePart("unit cost", () =>
      unitCostOf(deps, {
        bounds,
        from,
        to,
        inScope,
        productIds,
        clientId: scope?.kind === "client" ? (scope.clientId ?? null) : null,
      }),
    ),
    timePart("verify", () => verifyOf(deps, { mondays, current, bounds, from, to, inScope })),
    timePart("code health", () => codeHealthOf(deps, { mondays, current, bounds, inScope, scope })),
    timePart("asks", () => asksOf(deps, { mondays, current, bounds, from, to, inScope })),
  ]);

  return {
    week: shownWeek(picked, to, current),
    prev: picked > floor ? mondayKey(addWeeks(picked, -1)) : null,
    next: picked < current ? mondayKey(addWeeks(picked, 1)) : null,
    scope: scope && { kind: scope.kind, name: scope.name },
    withoutYou,
    flow,
    speed,
    unitCost,
    verify,
    codeHealth,
    asks,
  };
}
