import { addDays, addWeeks, dayKey, dayStart } from "./board-calendar";
import { SPEED_PARTS, type Speed, type SpeedCheck, type SpeedDay, type SpeedFigures, type SpeedPart, type SpeedWeek } from "./domain/chrome-status";
import { installsIn, lineSpeed, partFigures, partsOfTodos, PARTS_OF_TODOS_STATEMENTS, type Install, type LineSpeedWindow, type Part, type Window } from "./line-speed";
import { HOUR_GRACE_MS, hourAfter, kept, keptByItem, keptHours, WEEKS_KEEP_MS } from "./metrics-kept";
import type { CheckRunRow, PartTodoRow } from "./store/line-speed";
import { countClocked } from "./store/connection";
import type { SpeedReads } from "./metrics-screen-types";
export type { SpeedReads } from "./metrics-screen-types";

const DAYS = 7;

/** Where a window stands at `now`: ended by `settled`, still running, or yet to begin. */
const standing = (w: Window, now: number, settled = now) =>
  new Date(w.to).getTime() <= settled ? "finished" : new Date(w.from).getTime() <= now ? "live" : "future";

const keyOf = (windows: readonly Window[]) => windows.map((w) => `${new Date(w.from).toISOString()}/${new Date(w.to).toISOString()}`).join(" ");

/**
 * `read` over `windows`, in their order: the finished ones from the keep,
 * one batch for them all, and the running ones read now (`live` set). A
 * future window gets `empty`. A window is finished only once it ended by
 * `settled`, before which nothing it reads can still be written.
 */
async function byStanding<T>(
  name: string,
  windows: readonly Window[],
  { now, settled = now }: { now: number; settled?: number },
  read: (ws: Window[], live: boolean) => Promise<T[]>,
  empty: () => T,
): Promise<T[]> {
  const at = windows.map((w) => standing(w, now, settled));
  const finished = windows.filter((_, i) => at[i] === "finished");
  const live = windows.filter((_, i) => at[i] === "live");
  const [k, l] = await Promise.all([
    finished.length ? kept(`speed ${name} ${keyOf(finished)}`, () => read(finished, false), now) : Promise.resolve([] as T[]),
    live.length ? read(live, true) : Promise.resolve([] as T[]),
  ]);
  let fi = 0;
  let li = 0;
  return at.map((s) => (s === "finished" ? k[fi++] : s === "live" ? l[li++] : empty()));
}

/**
 * `read` for the windows still running, with what ended before today kept
 * (AFK-8511): each window's runs that ended before today's midnight come
 * from one kept part from its start, judged once and standing a day, since
 * a run's judgement never moves once its landing ends. Today's runs that
 * ended in a finished hour come from a kept part an hour each (`keptHours`),
 * and only the hours since the oldest run of a landing still running are
 * judged on each look (AFK-12250), one read for every window: until its
 * landing ends, a run's row and test times can still be written with an end
 * in an hour already over (`landingRunsFrom`). A part before today is read
 * afresh, never kept, while such a run started before midnight. The parts
 * are read for every product and cut to the scope here, so one keep serves
 * All and every product and client. A read that asks the breakdown or
 * memory, or one repo, reads straight through. Today's hours are read
 * through the index on a run's end (AFK-8894), and a part before today by
 * the scan, which a cold read of a day or more pays less for.
 */
function judgedToday(read: SpeedReads["checkRunWindows"], today: Date, now: number, runsFrom: string | null): SpeedReads["checkRunWindows"] {
  const t = today.toISOString();
  let live: Promise<CheckRunRow[]> | null = null;
  const all = (from: string, to: string) => read([{ from, to }], { productIds: null });
  // Today's hours, through the index on a run's end (AFK-8894); a day or more scans.
  const recent = (from: string, to: string) => read([{ from, to }], { productIds: null }, { recent: true });
  // The hour that run started in, from `HOUR_GRACE_MS` before it, and never past the hour now is in.
  const cut = [hourAfter(t, now), ...(runsFrom === null ? [] : [hourAfter(t, Date.parse(runsFrom))])].sort()[0];
  const sinceMidnight = async () => {
    return [...(await keptHours("speed check runs", t, cut, recent)), ...(await recent(cut, "infinity"))];
  };
  const beforeToday = async (from: string, to: string) => {
    if (runsFrom !== null && runsFrom < to) return await all(from, to);
    // The running week has a part before today but on a Monday, so the week's turn sets it, and a count is told so (AFK-12786).
    return await kept(`speed check runs ${from} ${to}`, () => (countClocked(), all(from, to)), now, WEEKS_KEEP_MS);
  };
  return async (windows, scope, o = {}) => {
    if (o.loading || o.memory?.length || scope.repo) return await read(windows, scope, o);
    const inScope = (r: CheckRunRow) => !scope.productIds || scope.productIds.includes(r.productId);
    const rows = await Promise.all(
      windows.map(async (w, i) => {
        const before = w.from < t ? beforeToday(w.from, w.to < t ? w.to : t) : Promise.resolve([]);
        const after = w.to > t ? (live ??= sinceMidnight()) : Promise.resolve([]);
        const [k, l] = await Promise.all([before, after]);
        return [...k, ...l.filter((r) => r.endedAt >= w.from && r.endedAt < w.to)].filter(inScope).map((r) => ({ ...r, i }));
      }),
    );
    return rows.flat();
  };
}

const EMPTY_WINDOW: LineSpeedWindow = { landings: null, checks: null, startToClose: { todos: 0, spread: null } };

function figuresOf(w: LineSpeedWindow, recorded: boolean): SpeedFigures {
  const l = w.landings;
  const slowest = w.checks?.slowest ?? null;
  return {
    done: w.startToClose.todos,
    startToCloseMs: w.startToClose.spread?.median ?? null,
    recorded,
    landed: l?.landed ?? 0,
    conflict: l?.conflict ?? 0,
    failed: l?.failed ?? 0,
    landToLandedMs: l?.landToLanded?.median ?? null,
    queueMs: l?.queue?.median ?? null,
    firstTime: l ? { todos: l.firstTime.todos, first: l.firstTime.first } : { todos: 0, first: 0 },
    slowestCheck:
      slowest && slowest.medianMs !== null
        ? { productId: slowest.productId, repo: slowest.repo, name: slowest.name, medianMs: slowest.medianMs, passed: slowest.passed }
        : null,
  };
}

/** Speed for the week starting `picked`, and the five before it, over `productIds` (null: every product). */
export async function buildSpeed(
  reads: SpeedReads,
  opts: {
    mondays: Date[];
    current: Date;
    productIds: string[] | null;
    /** At a product, its name, so no product is read for the checks. */
    productName: string | null;
    now: number;
  },
): Promise<Speed> {
  const { mondays, current, productIds, now } = opts;
  const scope = { productIds };
  const scopeKey = productIds ? [...productIds].sort().join(",") : "all";
  const picked = mondays[mondays.length - 1];
  const weekWindows: Window[] = mondays.map((m) => ({ from: m, to: addWeeks(m, 1) }));
  const days = Array.from({ length: DAYS }, (_, i) => addDays(picked, i));
  const dayWindows: Window[] = days.map((d) => ({ from: d, to: addDays(d, 1) }));
  // The installation's days (AFK-2761), so today's Landed is Overview's Landed today.
  const today = dayStart(new Date(now));

  // The six weeks and the seven days, kept or read by where each stands.
  const windows = [...weekWindows, ...dayWindows];
  // A running landing can still write a run ending before now (`landingRunsFrom`), so a window ending after that run began is read live.
  const runsFrom = await reads.landingRunsFrom();
  const settled = runsFrom === null ? now : Math.min(now, Date.parse(runsFrom) - HOUR_GRACE_MS);
  const liveReads = { ...reads, checkRunWindows: judgedToday(reads.checkRunWindows, today, now, runsFrom) };
  const [figures, installs, parts] = await Promise.all([
    byStanding(`figures ${scopeKey}`, windows, { now, settled }, (ws, live) => lineSpeed(live ? liveReads : reads, ws, scope), () => EMPTY_WINDOW),
    // Installs are the platform's, so no scope narrows them.
    // The week's finished days are none on a Monday, so their read is the week's turn's (AFK-12786).
    byStanding("installs", dayWindows, { now }, (ws, live) => (live || countClocked(), installsIn(reads, ws)), () => [] as Install[]),
    weekParts(reads, weekWindows[weekWindows.length - 1], today, now, scopeKey, scope),
  ]);
  const recorded = (i: number) => figures[i].landings !== null || figures[i].checks !== null;

  const weeks: SpeedWeek[] = mondays.map((m, i) => ({
    monday: dayKey(m),
    current: m.getTime() === current.getTime(),
    ...figuresOf(figures[i], recorded(i)),
  }));
  const dayRows: SpeedDay[] = days.map((d, i) => {
    const future = standing(dayWindows[i], now) === "future";
    const w = figures[mondays.length + i];
    return {
      date: dayKey(d),
      today: d.getTime() === today.getTime(),
      future,
      ...figuresOf(w, future || recorded(mondays.length + i)),
      installs: installs[i].map((x) => ({ version: x.version.slice(0, 8), at: x.firstBootedAt })),
    };
  });

  return {
    weeks,
    days: dayRows,
    parts,
    checks: await checksOf(reads, figures, mondays.length, opts.productName),
  };
}

/**
 * *Where the time went* for the week shown. A finished week's todos are
 * kept whole; the running week's todos closed on a finished day are kept,
 * and today's are listed on each visit, each todo's parts kept by todo
 * (AFK-8511): a closed todo's parts are clipped to its first Do and its
 * close, so only a todo closed since the last look, or closed again, reads
 * its events.
 */
async function weekParts(
  reads: SpeedReads,
  week: Window,
  today: Date,
  now: number,
  scopeKey: string,
  scope: { productIds: string[] | null },
): Promise<Speed["parts"]> {
  const read = async (w: Window, clocked: boolean) => {
    if (clocked) countClocked();
    const rows = await reads.partTodoWindows([storeWindow(w)], scope);
    const parts = await partsOf(reads, rows);
    return rows.map((r) => parts.get(r.id)!);
  };
  const keep = (w: Window, clocked = false) => kept(`speed parts ${scopeKey} ${keyOf([w])}`, () => read(w, clocked), now);
  let todos: Record<Part, number>[];
  if (standing(week, now) === "finished") todos = await keep(week);
  else {
    const before: Window = { from: week.from, to: today };
    const [k, l] = await Promise.all([
      // Read but on a Monday, so the week's turn sets it (AFK-12786).
      today.getTime() > new Date(week.from).getTime() ? keep(before, true) : Promise.resolve([]),
      todayParts(reads, { from: today, to: addDays(today, 1) }, now, scope),
    ]);
    todos = [...k, ...l];
  }
  const f = partFigures(todos);
  const rows: SpeedPart[] = SPEED_PARTS.map((part) => ({
    part,
    todos: f.parts[part].todos,
    medianMs: f.parts[part].spread?.median ?? null,
    p90Ms: f.parts[part].spread?.p90 ?? null,
  }));
  return { todos: f.todos, rows };
}

const storeWindow = (w: Window) => ({ from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() });

/**
 * `partsOfTodos` over `rows`, telling a count its statements are the
 * clock's (AFK-12786): whether a todo falls before today's midnight or
 * after it, and in the running week or the one before, moves with the
 * clock, and a part with no todos reads none. It tells the fixed number, so
 * a statement a todo made there would still show.
 */
async function partsOf(reads: SpeedReads, rows: readonly PartTodoRow[]) {
  if (rows.length) countClocked(PARTS_OF_TODOS_STATEMENTS);
  return await partsOfTodos(reads, rows);
}

/** Today's closed todos' parts, each kept by its todo, first Do and close. */
async function todayParts(reads: SpeedReads, w: Window, now: number, scope: { productIds: string[] | null }): Promise<Record<Part, number>[]> {
  const rows = await reads.partTodoWindows([storeWindow(w)], scope);
  const keyOf = (r: (typeof rows)[number]) => `${r.id} ${r.firstDoAt} ${r.closedAt}`;
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  const parts = await keptByItem(
    "speed todo parts",
    [...byKey.keys()],
    async (missing) => {
      const got = await partsOf(reads, missing.map((k) => byKey.get(k)!));
      return new Map(missing.map((k) => [k, got.get(byKey.get(k)!.id)!]));
    },
    now,
  );
  return rows.map((r) => parts.get(keyOf(r))!);
}

/**
 * The week shown's checks, each with its median on each day, over the week
 * and over the week before, and its lost runs. The rows are the checks that
 * ran in the week, grouped by product and repo.
 */
async function checksOf(
  reads: SpeedReads,
  figures: LineSpeedWindow[],
  weeks: number,
  productName: string | null,
): Promise<SpeedCheck[]> {
  const week = figures[weeks - 1].checks?.checks ?? [];
  if (week.length === 0) return [];
  const key = (c: { productId: string; repo: string; name: string }) => `${c.productId} ${c.repo} ${c.name}`;
  const index = (i: number) => new Map((figures[i].checks?.checks ?? []).map((c) => [key(c), c]));
  const last = weeks >= 2 ? index(weeks - 2) : new Map();
  const days = Array.from({ length: DAYS }, (_, d) => index(weeks + d));
  const names = productName
    ? null
    : await reads.productsByIds([...new Set(week.map((c) => c.productId))]);
  const rows: SpeedCheck[] = week.map((c) => ({
    productId: c.productId,
    product: productName ?? names?.get(c.productId)?.name ?? "Unknown product",
    repo: c.repo,
    name: c.name,
    days: days.map((d) => d.get(key(c))?.medianMs ?? null),
    testFiles: days.map((d) => d.get(key(c))?.testFiles ?? null),
    weekMs: c.medianMs,
    lastWeekMs: last.get(key(c))?.medianMs ?? null,
    runs: c.runs,
    lost: c.lost,
  }));
  return rows.sort((a, b) => a.product.localeCompare(b.product) || a.repo.localeCompare(b.repo) || (b.weekMs ?? 0) - (a.weekMs ?? 0));
}
