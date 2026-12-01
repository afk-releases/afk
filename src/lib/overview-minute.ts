import { addWeeks, dayKey, weekStart } from "./board-calendar";
import { monthBounds, monthKeyOf } from "./budget-periods";
import { isPaidProvider } from "./domain/clients";
import { monthNow } from "./limit-share";
import type { Store } from "./store";
import type { DoEventType } from "./store/measures";
import type { SpendCut, SpendRollup, SpendSpan } from "./domain/spend";
import { kept as keptPart } from "./metrics-kept";
import { handsOffBy } from "./metrics-screen";
import { outsideRequest } from "./request-note";
import { outsideReads } from "./store/reads";
import { startToCloseMs } from "./line-speed";
import { log } from "./log";

/**
 * What Overview's read takes at most once a minute (AFK-979, part P3 of
 * AFK-977's plan): the rows behind This week, each scope's spend in its
 * account's windows. Metrics' own read took 1.5 s on the real board on
 * 14 Oct, so it doesn't run on a poll. The integration environments' health
 * it once read went with AFK-10549, since no product keeps one (AFK-10070).
 *
 * **Each account's spend in the period Spend counts it by** (AFK-5269): a
 * subscription's last six weeks, a paid account's London month, a Kiro
 * seat's month of credits, each the running one.
 *
 * **One computation serves every scope.** It reads six calendar weeks of Do
 * ends and done todos once, for every product, and keeps one small row per
 * item; a scope's figures are cut from those rows on each read
 * (`weekFigures`), which costs no statement at all.
 *
 * **On demand, never awaited after the first** (settled with AFK-974): a
 * read is served what is kept, and where that is a minute old it starts a
 * fresh computation it does not wait on, outside the look's request
 * (AFK-5423). The server computes the first as it begins to serve
 * (`overview-minute-read.ts`), so a look waits only where it comes while
 * that runs, or after it failed. Nothing else runs while nobody looks.
 *
 * **The finished days are kept** (AFK-5423, AFK-8511): a computation reads
 * today's ends, events, done todos and spend afresh, and the days before it
 * from Metrics' keep, read again behind a look once `OVERVIEW_KEEP_MS` old.
 */

export const OVERVIEW_MINUTE_MS = 60_000;

/**
 * How long the minute's finished weeks stand before a look reads them again
 * behind itself: a day, against Metrics' hour, since each re-read is a cold
 * read of weeks on the pool and disk a look uses. A finished day moves only
 * by a todo reopened and closed again or spend placed late. A Do revived
 * after its last kept end needs no re-read: its later end is today, and the
 * live part's merge by session moves it there, while one live now has its
 * kept ends dropped (`keptWeekly`).
 */
export const OVERVIEW_KEEP_MS = 24 * 60 * 60 * 1000;

/** How many weeks This week draws: the week now running and the five before it, as Metrics does. */
export const OVERVIEW_WEEKS = 6;

/** One Do session's last end in the six weeks, and whether it finished without you (Metrics' *hands-off*). */
export interface EndRow {
  productId: string;
  week: number;
  handsOff: boolean;
}

/** One todo closed done in the six weeks, with what Metrics' Flow, Speed and Unit cost read of it. */
export interface DoneRow {
  productId: string;
  week: number;
  /** Filed to closed, where it had a Do (Metrics' *lead time*); null where it had none. */
  leadMs: number | null;
  /** From its first Do to its close, by line speed's definition (AFK-2374); null where it had no Do. */
  startToCloseMs: number | null;
  /** Every spend row on it, all time; null where it spent nothing of its own (Unit cost leaves those out). */
  costUsd: number | null;
}

/**
 * One of an account's windows, its dollars cut by product and by client-wide
 * session: a subscription's seven days, or the running month of a paid
 * account or a Kiro seat (AFK-5269).
 */
export interface SpendWindowRow {
  startsAt: string;
  resetsAt: string;
  products: Record<string, number>;
  /** A client's own client-wide sessions, which have no product (AFK-914). */
  clients: Record<string, number>;
}

export interface OverviewMinute {
  computedAt: string;
  /** Each week's Monday, `YYYY-MM-DD`, oldest first; the last is the week now running. */
  mondays: string[];
  ends: EndRow[];
  done: DoneRow[];
  /**
   * Each account Spend has a period for, its windows oldest first: a
   * subscription's last six weeks, and the month now running for a paid
   * account with a row of the ledger or a Kiro seat with a credits reading.
   */
  accounts: Record<string, SpendWindowRow[]>;
}

export type OverviewMinuteDeps = Pick<
  Store,
  | "doEndsSince"
  | "doEventsBetween"
  | "doneTodosBetween"
  | "firstDoAtFor"
  | "rollupSpend"
  | "accountsWithReadings"
  | "listAccounts"
  | "firstSpendAtOf"
  | "latestReadingsOf"
  | "limitWindowBounds"
  | "rollupSpendIn"
  | "sessionsByIds"
>;

/**
 * `rollupSpendIn` with the account windows that ended by `nowIso` kept as
 * one part for `OVERVIEW_KEEP_MS`, keyed by their bounds, so they are read
 * again only once another window ends or the part is a day old; the windows
 * still running are read afresh (AFK-5423). Each window's buckets keep their
 * place.
 */
export async function keptFinishedWindows(
  read: (spans: SpendSpan[], by: SpendCut[]) => Promise<SpendRollup[][]>,
  spans: SpendSpan[],
  by: SpendCut[],
  nowIso: string,
): Promise<SpendRollup[][]> {
  const ended = spans.filter((w) => w.to <= nowIso);
  const running = spans.filter((w) => w.to > nowIso);
  const [past, live] = await Promise.all([
    ended.length ? keptPart(`spend in ${by.join(",")} ${JSON.stringify(ended)}`, () => read(ended, by), Date.now(), OVERVIEW_KEEP_MS) : [],
    running.length ? read(running, by) : [],
  ]);
  let e = 0;
  let r = 0;
  return spans.map((w) => (w.to <= nowIso ? past[e++] : live[r++]));
}

const HANDS_OFF_EVENTS: readonly DoEventType[] = ["user_input", "permission_request"];

/** Everything This week and the spend figures read, for every scope at once. */
export async function computeOverviewMinute(deps: OverviewMinuteDeps, nowIso = new Date().toISOString()): Promise<OverviewMinute> {
  const now = new Date(nowIso);
  // The installation's weeks (AFK-2761), cut as Metrics cuts them.
  const current = weekStart(now);
  const mondays = Array.from({ length: OVERVIEW_WEEKS }, (_, i) => addWeeks(current, i - (OVERVIEW_WEEKS - 1)));
  const bounds = mondays.map((m) => [m.getTime(), addWeeks(m, 1).getTime()] as const);
  const from = mondays[0];
  const to = addWeeks(current, 1);
  const weekOf = (iso: string) => {
    const t = Date.parse(iso);
    return bounds.findIndex(([a, b]) => t >= a && t < b);
  };

  /* ---- hands-off, as Metrics reads it ---- */
  const ends = (await deps.doEndsSince(from.toISOString())).filter((e) => weekOf(e.endedAt) >= 0);
  const since = ends.reduce((a, e) => (e.createdAt < a ? e.createdAt : a), from.toISOString());
  const handsOff = handsOffBy(await deps.doEventsBetween(HANDS_OFF_EVENTS, since, to.toISOString()));

  /* ---- lead time, Start to close and cost per done todo ---- */
  const done = await deps.doneTodosBetween(from.toISOString(), to.toISOString());
  const firstDo = await deps.firstDoAtFor(done.map((t) => t.id));
  const costOf = new Map<string, number>();
  for (const b of await deps.rollupSpend({ by: ["todo"] })) if (b.todoId) costOf.set(b.todoId, b.costUsd);

  /* ---- spend, in each account's own windows (as Spend reads it) ---- */
  const accounts: Record<string, SpendWindowRow[]> = {};
  const spendFrom = new Date(now.getTime() - OVERVIEW_WEEKS * 7 * 24 * 60 * 60 * 1000).toISOString();
  // Every account's periods, their buckets and their loose sessions, each one
  // statement however many accounts (AFK-2126). A subscription's are its
  // weeks; a paid account's the London month, once its ledger holds a row;
  // a seat's its month of credits, from the reset it last reported, as
  // Spend cuts each (AFK-5269).
  // A removed account's past spend counts too (AFK-8556).
  const [read, every] = await Promise.all([deps.accountsWithReadings({ removed: true }), deps.listAccounts({ removed: true })]);
  const weekly = read.filter((a) => !isPaidProvider(a.provider) && a.provider !== "kiro").map((a) => a.id);
  const seats = read.filter((a) => a.provider === "kiro").map((a) => a.id);
  const paid = every.filter((a) => isPaidProvider(a.provider)).map((a) => a.id);
  const [windowsOf, credits, spentPaid] = await Promise.all([
    deps.limitWindowBounds({ from: spendFrom, to: nowIso, accountIds: weekly }),
    deps.latestReadingsOf("monthly_credits", seats),
    deps.firstSpendAtOf(paid),
  ]);
  const month = monthBounds(monthKeyOf(now))!;
  const spans = [
    ...weekly.flatMap((id) => (windowsOf.get(id) ?? []).slice(-OVERVIEW_WEEKS).map((w) => ({ ...w, accountId: id }))),
    ...seats.flatMap((id) => {
      const r = credits.get(id);
      return r ? [{ ...monthNow(new Date(r.resetsAt).toISOString(), now.getTime()), accountId: id }] : [];
    }),
    ...paid.filter((id) => spentPaid.has(id)).map((id) => ({ startsAt: month.start, resetsAt: month.end, accountId: id })),
  ];
  const bucketsOf = await deps.rollupSpendIn(
    spans.map((w) => ({ from: w.startsAt, to: w.resetsAt, accountId: w.accountId })),
    ["product", "session"],
  );
  const loose = [...new Set(bucketsOf.flat().filter((b) => !b.productId && b.sessionId).map((b) => b.sessionId!))];
  const sessions = await deps.sessionsByIds(loose);
  for (const w of spans) accounts[w.accountId] ??= [];
  for (const id of weekly) accounts[id] ??= [];
  spans.forEach((w, i) => {
    const row: SpendWindowRow = { startsAt: w.startsAt, resetsAt: w.resetsAt, products: {}, clients: {} };
    for (const b of bucketsOf[i]) {
      if (b.productId) row.products[b.productId] = (row.products[b.productId] ?? 0) + b.costUsd;
      else {
        const s = b.sessionId ? sessions.get(b.sessionId) : undefined;
        if (s?.altitude === "client") row.clients[s.attachId] = (row.clients[s.attachId] ?? 0) + b.costUsd;
      }
    }
    accounts[w.accountId].push(row);
  });

  return {
    computedAt: nowIso,
    mondays: mondays.map((m) => dayKey(m)),
    ends: ends.map((e) => ({ productId: e.productId, week: weekOf(e.endedAt), handsOff: handsOff(e) })),
    done: done
      .filter((t) => weekOf(t.closedAt) >= 0)
      .map((t) => {
        const first = firstDo.get(t.id);
        const cost = costOf.get(t.id) ?? 0;
        return {
          productId: t.productId,
          week: weekOf(t.closedAt),
          leadMs: first ? Math.max(0, Date.parse(t.closedAt) - Date.parse(t.createdAt)) : null,
          startToCloseMs: first ? startToCloseMs(first, t.closedAt) : null,
          // Spend of its own (AFK-495). Every done todo, with a kind or not (AFK-3404).
          costUsd: cost > 0 ? cost : null,
        };
      }),
    accounts,
  };
}

interface Kept {
  value: OverviewMinute | null;
  at: number;
  flight: Promise<OverviewMinute> | null;
  /** The last computation's failure, cleared once one answers. */
  failure: { error: unknown; at: number } | null;
}

/** On `globalThis`, since Next can load this module once per bundle. */
const g = globalThis as unknown as { __afkOverviewMinuteV2?: Kept };
const kept = (): Kept => (g.__afkOverviewMinuteV2 ??= { value: null, at: 0, flight: null, failure: null });

/**
 * What is kept, computing afresh at most once a minute. Only a call that
 * finds nothing kept waits; a later one past the minute starts a computation
 * it does not wait on, outside the request it is part of and whatever read
 * it is in, so neither the route's read memo nor its timings count its
 * statements as the look's (AFK-5423). A failed computation starts again at
 * most once a minute (rule 2.14): meanwhile the last good minute answers,
 * logged, and with none a look gets the failure.
 */
export async function overviewMinute(
  compute: () => Promise<OverviewMinute>,
  now = Date.now(),
): Promise<OverviewMinute> {
  const k = kept();
  const refresh = () =>
    (k.flight ??= outsideRequest(() =>
      outsideReads(() =>
        compute()
          .then(
            (value) => {
              Object.assign(k, { value, at: Date.now(), failure: null });
              return value;
            },
            (error: unknown) => {
              k.failure = { error, at: Date.now() };
              throw error;
            },
          )
          .finally(() => {
            k.flight = null;
          }),
      ),
    ));
  const failedLately = k.failure !== null && now - k.failure.at < OVERVIEW_MINUTE_MS;
  if (k.value) {
    if (now - k.at >= OVERVIEW_MINUTE_MS && !k.flight && !failedLately) {
      refresh().catch((e) => log.error("overview-minute", "Overview's minute failed", e));
    }
    return k.value;
  }
  if (k.flight || !failedLately) return await refresh();
  throw k.failure!.error;
}

/** Forget what is kept: for tests. */
export function forgetOverviewMinute(): void {
  g.__afkOverviewMinuteV2 = { value: null, at: 0, flight: null, failure: null };
}
