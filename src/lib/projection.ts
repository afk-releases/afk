import type { LiveStretch, ProjectionDone, ProjectionRecord } from "./store/measures";
import type { LandingNow } from "./store/landings";
import type { LanderFigure } from "./line-speed";
import { shareQueue } from "./cell-share";
import { burnOf, classOf, paceHold } from "./pace";
import { TODO_SIZES, type TodoSize } from "./domain/todos";
import { tierOneGate, type TierOneGate } from "./meter-guard";
import type { TierOneTodo } from "./store/delivery-lead";
import { runPool, type PoolRun, type SchedulePool } from "./projection-pool";
import { log } from "./log";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { outsideReads } from "./store/reads";
import { interleave, startsTaken } from "./order";
import type { Averages, ClassAverage, RecordedEvent, ScheduleAverages } from "./projection-types";
export type { LanderAverage, RecordedEvent } from "./projection-types";
export type { Averages } from "./projection-types";
export type { ClassAverage, ScheduleAverages } from "./projection-types";

/**
 * The projection (AFK-1182, part P4 of epic AFK-1179's plan; AFK-1445):
 * rolling averages from each product's own record, and a schedule of a
 * cell's work within its slots. The Roadmap draws each row's bar from it,
 * Backlog its horizons, Overview its run-out and the pace popover its
 * what-if. Pure and store-free: the orders, the paces, the slots and the
 * record are handed in, so the same cell run at another pace is the what-if.
 *
 * Since AFK-1445 (P1 of AFK-1440's plan) it schedules as the sweep starts:
 * every product a cell serves together, a free slot to the client furthest
 * below its weight (`pickByShare`), incidents first, each start held by its
 * product's pace as `paceHold` holds the sweep, and work already under way
 * revived ahead of new work. Only running holds a slot: a Do runs for its
 * class's mean slot time (AFK-4521), and a wait in the Inbox lasts the
 * median for its kind and holds none.
 *
 * Since AFK-1474 (P4) it keeps back the share of the cell's slot time that
 * work filed later has taken (`reserveFrom`): each slot gives the open line
 * only what is left of its time, so the line's running stretches lengthen.
 * No todo is invented and nothing new is drawn.
 *
 * Since AFK-2471 each todo lands after its run, through a first-come queue
 * per product and repo, one landing at a time, as each repo's lander lands:
 * its slot time is its Dos' live time outside its landings plus its
 * verifications', the landing holds no slot, and after the restart its Do
 * wakes into a free slot to prove and close.
 *
 * Since AFK-3122 a cell runs at its used slots (`usedSlots`): the slots its
 * Dos filled over the 14 days, not every one it has, and the lander's time
 * is wall-clock, since the reserve already keeps back the slot time later
 * work runs in.
 *
 * Since AFK-3144 each new start also waits on its product's subscription
 * pool as the meter guard holds the sweep (`projection-pool.ts`), and the
 * reserve keeps back money as well as slot time: a running Do's burn
 * accrues over wall-clock time, the kept-back share standing for the later
 * work that runs in it.
 *
 * Since AFK-3145 each todo rests between its landing and its wake, holding
 * no slot, for its class's mean rests, and a Do resting on an install or a
 * delivery it recorded clears by what that place's slower landings took.
 *
 * Since AFK-3407 a todo's class is its size, as afk read it from its text:
 * its Do's time, its rests, its Inbox waits and its Do's cost come from the
 * product's done todos of that size, and only its filer's answer cost from
 * whether it is in an epic (`classOf`).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The pace's window, in hours: it holds over the rolling last seven days (AFK-3595). */
const WINDOW_HOURS = 7 * 24;
const EPS = 1e-9;

/**
 * When an event a todo's proof waits for next happens (AFK-3166): at `at`
 * plus whole multiples of `everyHours`, each `slipHours` late. From the
 * schedule the product stores where it stores one (its deck's cadence, its
 * passes' intervals), else from the record's last occurrence and median gap.
 */
export interface EventTiming {
  at: string;
  everyHours: number;
  slipHours: number;
}

/** A size class with fewer done todos that a Do ran than this takes the product's whole record (AFK-3407). */
export const MIN_CLASS = 5;

/**
 * What a product with no record yet is projected with: afk's own figures at
 * 16:00 on 16 Oct 2026, as AFK-1123 measured them, with its Inbox medians at
 * 11:45 on 19 Oct (AFK-1440), its median slot time and wake over the 14
 * days to 16:51 on 24 Oct (AFK-2471), and its mean live hours over the 14
 * days to 21:00 on 25 Oct (AFK-1946), which is each class's running time too
 * (AFK-4521). A class or a median with a record of
 * its own uses that instead. It lands nothing, so it has no landers, and a
 * todo done costs the two classes' mean. Its sizes and its whole record are
 * afk's over the 14 days to 00:00 UTC on 28 Oct 2026, before the cutover
 * (AFK-3407), every todo in them sized by AFK-3404's backfill.
 */
export const FIRST_GUESS: ScheduleAverages = {
  inEpic: { hours: 6.4, youHours: 1.8, runHours: 1.35, wakeHours: 0.04, burnHours: 1.35, waitsPerTodo: 0, restsHours: 0, doUsd: 12.2, filerUsd: 3.4, usd: 15.6, n: 0 },
  outside: { hours: 1.8, youHours: 0.9, runHours: 0.74, wakeHours: 0.02, burnHours: 0.74, waitsPerTodo: 0, restsHours: 0, doUsd: 4.6, filerUsd: 0.9, usd: 5.5, n: 0 },
  bySize: {
    S: { hours: 6.76, youHours: 0.59, runHours: 0.35, wakeHours: 0.02, burnHours: 0.35, waitsPerTodo: 0, restsHours: 4.28, doUsd: 2.98, filerUsd: 1.09, usd: 4.07, n: 0 },
    M: { hours: 6.5, youHours: 1.44, runHours: 0.63, wakeHours: 0.03, burnHours: 0.63, waitsPerTodo: 0, restsHours: 3.55, doUsd: 6.37, filerUsd: 2.77, usd: 9.14, n: 0 },
    L: { hours: 10.31, youHours: 2.64, runHours: 1.37, wakeHours: 0.06, burnHours: 1.37, waitsPerTodo: 0, restsHours: 5.39, doUsd: 15.71, filerUsd: 5.66, usd: 21.37, n: 0 },
    XL: { hours: 10.33, youHours: 3.51, runHours: 1.58, wakeHours: 0.06, burnHours: 1.58, waitsPerTodo: 0, restsHours: 4.16, doUsd: 36.11, filerUsd: 7.92, usd: 44.03, n: 0 },
  },
  whole: { hours: 8.1, youHours: 1.83, runHours: 0.89, wakeHours: 0.04, burnHours: 0.89, waitsPerTodo: 0, restsHours: 4.34, doUsd: 11.12, filerUsd: 3.16, usd: 14.28, n: 0 },
  inboxHours: { question: 1.2, ask: 1.4 },
  restHours: 0.1,
  landers: [],
  arrivals: {},
  events: {},
  usdPerTodo: 10.55,
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const ms = (iso: string) => Date.parse(iso);

/** The place a recorded wait names, as `Averages.arrivals` keys it: an install of the board, or a target taking a repo's commits. */
export function arrivalKey(wait: { kind: "install" } | { kind: "delivery"; target: string; repo: string }): string {
  return wait.kind === "install" ? "install" : `delivery ${wait.target} ${wait.repo}`;
}

/**
 * The version of the averages the store keeps (AFK-5795), named in their
 * settings key so the next release never reads this one's row as its own.
 * Move it with any change to `Averages`' shape or to how `projectionRecords`
 * and `averagesFrom` work them out; a test pins it to a fixed board's answer.
 */
export const AVERAGES_KEPT_VERSION = 2;

/**
 * The averages a product's record gives at `to`. The hours, the Inbox share
 * and the Do's spend are averaged over the todos a Do closed; the filer's
 * answers over every todo closed done, most of which asked nothing. Running
 * time is the mean of the Dos' slot time (AFK-4521); Inbox stays and the
 * wake are medians, and how many Inbox items a todo puts in is the median count.
 * Its landers are `landersOf`'s, the decider of a repo's landing figures.
 * Each size is averaged over that size's done todos (AFK-3407), and a size
 * fewer than `MIN_CLASS` of them ran takes the whole record, unless the
 * whole record has none that ran either.
 */
export function averagesFrom(record: ProjectionRecord, to: string, landers: readonly LanderFigure[] = []): Averages {
  const end = ms(to);
  const from = end - 14 * DAY;
  const waitsByRef = new Map<string, number>();
  const countByRef = new Map<string, number>();
  const stays: number[] = [];
  for (const w of record.inboxWaits) {
    const gone = Math.min(w.goneAt ? ms(w.goneAt) : end, end);
    const h = Math.max(gone - ms(w.arrivedAt), 0) / HOUR;
    waitsByRef.set(w.ref, (waitsByRef.get(w.ref) ?? 0) + h);
    countByRef.set(w.ref, (countByRef.get(w.ref) ?? 0) + 1);
    if (w.goneAt && ms(w.arrivedAt) >= from && ms(w.goneAt) <= end) stays.push(h);
  }
  const filerByRef = new Map<string, number>();
  for (const f of record.filerAnswers) filerByRef.set(f.ref, (filerByRef.get(f.ref) ?? 0) + f.usd);

  const klass = (all: readonly ProjectionDone[], guess: ClassAverage): ClassAverage => {
    const ran = all
      .map((d) => ({ d, h: d.startedAt ? (ms(d.closedAt) - ms(d.startedAt)) / HOUR : 0 }))
      .filter((x) => x.h > 0);
    // The mean, not the median (AFK-4521): what a day's slots finish is a sum of running times, long Dos included.
    const runHours = mean(all.filter((d) => d.runH > 0).map((d) => d.runH)) ?? guess.runHours;
    const wakes = all.filter((d) => d.runH > 0 && d.wakeH !== null && d.wakeH !== undefined).map((d) => d.wakeH!);
    const wakeHours = median(wakes) ?? guess.wakeHours;
    const burnHours = runHours;
    const restsHours = mean(all.filter((d) => d.runH > 0 && d.restH !== undefined).map((d) => d.restH!)) ?? guess.restsHours ?? 0;
    // Over the todos that landed alone (AFK-11673); not said where none did, so the schedule takes `restsHours`.
    const afterLanding = mean(all.filter((d) => d.runH > 0 && d.restAfterH != null).map((d) => d.restAfterH!));
    const restsAfterLandingHours = afterLanding ?? guess.restsAfterLandingHours;
    const after = restsAfterLandingHours === undefined ? {} : { restsAfterLandingHours };
    if (!ran.length) return { ...guess, runHours, wakeHours, burnHours, restsHours, ...after };
    const hours = mean(ran.map((x) => x.h))!;
    const youHours = Math.min(mean(ran.map((x) => waitsByRef.get(x.d.ref) ?? 0))!, hours);
    const doUsd = mean(ran.map((x) => x.d.doUsd))!;
    const filerUsd = mean(all.map((d) => filerByRef.get(d.ref) ?? 0))!;
    const waitsPerTodo = median(all.map((d) => countByRef.get(d.ref) ?? 0))!;
    return { hours, youHours, runHours, wakeHours, burnHours, waitsPerTodo, restsHours, ...after, doUsd, filerUsd, usd: doUsd + filerUsd, n: ran.length };
  };

  const whole = klass(record.done, FIRST_GUESS.whole!);
  const wholeRan = record.done.some((d) => d.runH > 0);
  const bySize = Object.fromEntries(
    TODO_SIZES.map((size) => {
      const mine = record.done.filter((d) => d.size === size);
      const thin = mine.filter((d) => d.runH > 0).length < MIN_CLASS;
      return [size, thin && wholeRan ? whole : klass(mine, FIRST_GUESS.bySize![size])];
    }),
  ) as Record<TodoSize, ClassAverage>;

  const askStays = record.askStays.map((a) => (ms(a.goneAt) - ms(a.arrivedAt)) / HOUR);
  const weekAgo = end - 7 * DAY;
  const lastWeek = record.done.filter((d) => ms(d.closedAt) > weekAgo && ms(d.closedAt) <= end);
  const lastWeekUsd = lastWeek.reduce((n, d) => n + d.doUsd + (filerByRef.get(d.ref) ?? 0), 0);
  return {
    at: new Date(end).toISOString(),
    lastWeekUsdPerDay: lastWeekUsd / 7,
    inEpic: klass(record.done.filter((d) => d.inEpic), FIRST_GUESS.inEpic),
    outside: klass(record.done.filter((d) => !d.inEpic), FIRST_GUESS.outside),
    whole,
    bySize,
    inboxHours: {
      question: median(stays) ?? FIRST_GUESS.inboxHours.question,
      ask: median(askStays) ?? FIRST_GUESS.inboxHours.ask,
    },
    restHours: median(record.wakes ?? []) ?? FIRST_GUESS.restHours,
    landers: landers.map((l) => ({ repo: l.repo, perTodo: l.perTodo, landingHours: l.landingMs / HOUR, restartHours: l.restartMs / HOUR })),
    arrivals: arrivalsFrom(record.arrivals ?? []),
    events: eventsFrom(record.events ?? []),
    usdPerTodo: mean(record.done.map((d) => d.doUsd + (filerByRef.get(d.ref) ?? 0))) ?? FIRST_GUESS.usdPerTodo,
  };
}

/** Each place's arrival hours, sorted, by `arrivalKey` (AFK-3145). */
function arrivalsFrom(rows: NonNullable<ProjectionRecord["arrivals"]>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const r of rows) {
    const key = r.target === "install" ? "install" : arrivalKey({ kind: "delivery", target: r.target, repo: r.repo });
    (out[key] ??= []).push(r.h);
  }
  for (const xs of Object.values(out)) xs.sort((a, b) => a - b);
  return out;
}

/** Each event's last occurrence, median gap and median slip past when it was due (AFK-3166). */
function eventsFrom(rows: NonNullable<ProjectionRecord["events"]>): Record<string, RecordedEvent> {
  const by = new Map<string, { at: number; dueAt: number | null }[]>();
  for (const r of rows) {
    let xs = by.get(r.event);
    if (!xs) by.set(r.event, (xs = []));
    xs.push({ at: ms(r.at), dueAt: r.dueAt ? ms(r.dueAt) : null });
  }
  const out: Record<string, RecordedEvent> = {};
  for (const [event, xs] of by) {
    xs.sort((a, b) => a.at - b.at);
    const gaps = xs.slice(1).map((x, i) => (x.at - xs[i].at) / HOUR);
    const slips = xs.flatMap((x) => (x.dueAt === null ? [] : [Math.max(x.at - x.dueAt, 0) / HOUR]));
    out[event] = { lastAt: new Date(xs[xs.length - 1].at).toISOString(), gapHours: median(gaps), slipHours: median(slips) ?? 0 };
  }
  return out;
}

/**
 * When an event next happens at or after `atMs` (AFK-3166), in ms: the
 * first of `at + k × every + slip`, over whole k, that is no earlier. Null
 * where it has no cadence.
 */
export function nextOccurrence(timing: EventTiming, atMs: number): number | null {
  const every = timing.everyHours * HOUR;
  if (!(every > 0)) return null;
  const first = ms(timing.at) + timing.slipHours * HOUR;
  return first + Math.ceil((atMs - first) / every - EPS) * every;
}

/* ---- the schedule ---- */

/** One open todo, as the order hands it in. */
export interface ProjectedTodo {
  ref: string;
  inEpic: boolean;
  /** Its size as afk read it (AFK-3407); a todo with none is weighed by the product's whole record. */
  size?: TodoSize | null;
  /** Refs of the todos it needs done first, on any product. */
  needs?: readonly string[];
  /** When its Do started, where it is under way now. */
  startedAt?: string | null;
  /**
   * How work under way stands now (AFK-1445), read where `startedAt` is
   * set: a Do live in one of the cell's slots, or resting with its slot
   * given back. Running where not said.
   */
  underWay?: "running" | "resting";
  /** Resting on a question card or stuck row of its own in the Inbox. */
  inbox?: boolean;
  /** Resting on a clock: when it wakes. */
  restUntil?: string | null;
  /**
   * Resting on a wait its Do recorded for an install or a delivery carrying
   * a commit (AFK-3145): the place, as `arrivalKey` names it, and since when
   * it has waited, from the landing of the commit it waits on where one
   * landed it, else from when the wait was written.
   */
  waitsOn?: { place: string; since: string | null } | null;
  /**
   * What its proof waits for once it lands, as afk read it from its text
   * (AFK-3166, `todo-waits.ts`): an anchor, as `arrivalKey` names its place
   * less the repo ("install", or "delivery <target>"), then a window in hours
   * or an event; and the todos whose landing its wake waits for. An anchor,
   * window or event stands in for its class's rest; refs alone hold its wake
   * and leave the rest. None where not read, or read as no wait.
   */
  forecast?: TodoForecast | null;
  /** Marked an incident: started ahead of everything else (AFK-1181). */
  incident?: boolean;
  /**
   * It waits, and so sits outside the order (the plan's decision 19): on a
   * date, given as `waitsUntil`, or on something with no date.
   */
  waiting?: boolean;
  waitsUntil?: string | null;
  /**
   * Placed but still awaiting its readiness check, on a product that checks
   * one (AFK-1421): the sweep starts nothing unchecked, and nothing says when
   * the check comes, so it sits outside the order as a wait does (AFK-1563).
   */
  checking?: boolean;
}

/** A todo's forecast, as the schedule takes it: see `ProjectedTodo.forecast`. */
export interface TodoForecast {
  anchor: string | null;
  windowHours: number | null;
  event: string | null;
  provesAfter: readonly string[];
}

/** One Roadmap row: an epic, an exploration's loose todos, or its additions to an epic. */
export interface ProjectedRow {
  key: string;
  /** Placed in your order, or held in Not placed yet. Held work never starts. */
  placed: boolean;
  /** Its open todos, in the order they are taken. */
  todos: readonly ProjectedTodo[];
  /** Whether any of its todos, open or done, had a Do start before now. */
  beganBefore?: boolean;
}

export interface ProjectionInput {
  now: string;
  /** The rows, placed ones in your order; held ones anywhere among them. */
  rows: readonly ProjectedRow[];
  /** Upkeep's ordered todos, in the order the balance standard gives them. */
  upkeep?: readonly ProjectedTodo[];
  /** Open incidents, whatever row they are in: they start first. */
  incidents?: readonly ProjectedTodo[];
  /** Work under way outside the placed rows and upkeep's order: it holds slots, and is shown nowhere. */
  elsewhere?: readonly ProjectedTodo[];
  /**
   * The one order the sweep starts in, by ref (AFK-1325): the placed rows'
   * todos interleaved with upkeep's at its share of the starts. One it
   * leaves out goes after it, the rows' before upkeep's.
   */
  order?: readonly string[];
  /**
   * Upkeep's share of the starts, in percent, and the Dos started today by
   * lane, oldest first, as the sweep's `startsTaken` reads them (AFK-7090).
   * Where said, each moment's startable todos take their turns as the sweep
   * would interleave them then, a placed row's as the Roadmap's and
   * upkeep's as its own, so a todo whose need is met starts at its lane's
   * next turn. Where not said, they start in `order`.
   */
  lanes?: { share: number; startedToday: readonly ("roadmap" | "upkeep")[] };
  /** Every open todo a need may name, on any product: a need not in it is met. */
  open: ReadonlySet<string>;
  /** The open asks among them, each cleared after the median ask. */
  asks?: ReadonlySet<string>;
  /**
   * The pace that holds the sweep, dollars a day, roadmap and upkeep
   * together (AFK-1187, AFK-1325): the chosen one, or the one tried. Null
   * where none holds it, as the sweep is held by none.
   */
  pace: { perDay: number | null };
  averages: ScheduleAverages;
  /** Where today's horizon ends. The end of the UTC day when not said. */
  todayEnds?: string;
  /**
   * What spent from the pace over the seven days before now, by the hour it
   * fell in, keyed by the hour's start (AFK-1946, AFK-3595): the window is
   * seeded with it, and each hour rolls off 168 hours after it. Roadmap,
   * upkeep and overhead.
   */
  spentHours?: Readonly<Record<string, number>>;
  /** What it spends a day on no todo (AFK-1946): accrued into the window as the schedule runs, and weighed by the gate. */
  overheadPerDay?: number;
  /** Incidents' spend this London week: under the reserve, an incident starts past the pace (decision 42). */
  incidentWeekUsd?: number;
  /** How many Dos its cell runs at once; none said is no limit. */
  slots?: number | null;
}

/** One product of a cell, as `projectCell` takes it. */
export interface CellProduct extends Omit<ProjectionInput, "now" | "todayEnds" | "slots"> {
  productId: string;
  clientId: string;
  /** Its client's name, as the meter guard's clause names it to this product's readers alone. */
  clientName?: string;
  /** The pool it draws on (`SchedulePool.id`); none where not said, and nothing holds it on money but its pace. */
  poolId?: string | null;
  /** When each event its todos' forecasts name next happens (AFK-3166); none where not said, and a forecast naming one keeps its class's rest. */
  events?: Readonly<Record<string, EventTiming>>;
}

/** A cell's work, every product it serves (AFK-1445). */
export interface CellInput {
  now: string;
  /** Where today ends: London's. The end of the UTC day when not said. */
  todayEnds?: string;
  /** How many Dos the cell runs at once; null where it has no count. */
  slots: number | null;
  /** Each client's weight in the cell, 1 where unsaid. */
  weights?: ReadonlyMap<string, number>;
  products: readonly CellProduct[];
  /** The sweep's one list across the products (`acrossProducts`), by ref; each product's own order where not said. */
  order?: readonly string[];
  /** The share of its slot time work filed later takes, by hours ahead (AFK-1474); none kept back where not said. */
  reserve?: readonly ReserveShare[];
  /**
   * Landing now (AFK-2471): every landing of its products in flight, in each
   * repo's queue order, and each landed on an open todo since its Do
   * started. None where not said.
   */
  landings?: readonly LandingNow[];
  /**
   * The pools its products draw on (AFK-3144), each run forward as the
   * schedule spends into it. None where not said.
   */
  pools?: readonly SchedulePool[];
  /** The open tier-1 upkeep todos (AFK-3084): one per client starts past the meter guard at a time (`tierOneGate`). */
  tierOne?: readonly TierOneTodo[];
}

/** Where one todo falls, in hours from now. */
export interface TodoProjection {
  ref: string;
  row: string | null;
  /** Hours from now: it starts (0 for work under way), its running gives way to waiting on you, it ends. */
  startH: number;
  youFromH: number;
  endH: number;
  startsAt: string;
  endsAt: string;
  /** Under way now. */
  underWay: boolean;
  /** Its stretches: running, landing (its queue, the lander and the restart), and waiting on you in the Inbox. */
  spans: Segment[];
}

export type SegmentKind = "work" | "you" | "landing" | "idle";

/** One stretch of a todo's life in the schedule, in hours from now. */
export interface Segment {
  kind: SegmentKind;
  fromH: number;
  toH: number;
}

/**
 * A stretch as the Roadmap draws it (AFK-3147): work, its landing among it,
 * or nothing running, which is also how waiting on you and a rest draw.
 */
export interface Stretch {
  kind: "work" | "idle";
  fromH: number;
  toH: number;
}

export interface RowProjection {
  key: string;
  placed: boolean;
  /** What its remaining todos cost at the averages, waiting work left out. */
  usd: number;
  /** Its work began before now, so its bar runs off the left edge... */
  beganBefore: boolean;
  /** ...solid where some of it is running now, dashed where it stopped. */
  runningNow: boolean;
  /** Its bar: work, its landings among it, and nothing running between (AFK-3147). */
  segments: Stretch[];
  /** Its todos waiting on a date, and those whose needs nothing placed will meet or awaiting their readiness check (`until` null, `checking` on the latter). */
  waits: { ref: string; until: string | null; checking?: true }[];
  /** A held row: where it would land if placed last now, in hours from now. */
  ifPlacedLast: { fromH: number; toH: number } | null;
}

export interface Projection {
  now: string;
  rows: RowProjection[];
  /** Every scheduled todo, roadmap and upkeep, by ref. */
  todos: Record<string, TodoProjection>;
  /**
   * Where your placed order runs out, in hours from now and as an instant;
   * null where it never does, as in a cell that runs nothing at once.
   */
  runOutH: number | null;
  runOutAt: string | null;
  /** Todos running or starting before today's end, and before seven days from now. */
  horizons: { today: string[]; week: string[] };
  /** Upkeep's ordered todos' cost at the averages. */
  upkeepUsd: number;
  /**
   * What holds the product's first new start past now, where something does
   * (AFK-3144): its pace, the pool's meter guard, or a pool with nothing
   * usable; until when (null where it never starts), and the hold's reason
   * as its line says it, naming only this product's own client.
   */
  poolHold: { kind: "pace" | "meter" | "account"; untilAt: string | null; clause: string } | null;
}

/** The projection's first hold where it is the subscription pool's, not the pace's (AFK-3149). */
export function poolHoldOf(projection: Pick<Projection, "poolHold">): { kind: "meter" | "account"; clause: string; untilAt: string | null } | null {
  const hold = projection.poolHold;
  return hold && hold.kind !== "pace" ? { kind: hold.kind, clause: hold.clause, untilAt: hold.untilAt } : null;
}

/** Schedule one product as a cell of its own: its slots, where given, its pace and its order. */
export function project(input: ProjectionInput): Projection {
  const one: CellProduct = { ...input, productId: "", clientId: "" };
  return projectCell({ now: input.now, todayEnds: input.todayEnds, slots: input.slots ?? null, products: [one], order: input.order }).get("")!;
}

/**
 * What a cell spends a day with every slot running these todos (AFK-1445):
 * its slots, around the clock, at what a running Do of their classes spends
 * an hour. Where the pace is above it, the cell, not the pace, is what limits
 * the product.
 */
export function fullCellUsdPerDay(slots: number, todos: readonly Pick<ProjectedTodo, "inEpic" | "size">[], averages: ScheduleAverages): number {
  const classes = todos.length ? todos.map((t) => classOf(t, averages)) : [averages.whole ?? averages.inEpic];
  const usd = classes.reduce((n, k) => n + k.usd, 0);
  const run = classes.reduce((n, k) => n + k.runHours, 0);
  return run > 0 ? (slots * 24 * usd) / run : 0;
}

/**
 * The lander's limit (AFK-2471): for each repo a product lands in, what it
 * spends a day with its lander never idle, 24 hours over a todo's lander time
 * there at what a todo done costs. The lowest is the limit, named with its
 * repo and a landing's minutes. Like `fullCellUsdPerDay`, it ignores the
 * reserve. Null where the product lands nothing.
 */
export function landerLimit(averages: Pick<ScheduleAverages, "landers" | "usdPerTodo">): { repo: string; minutes: number; usdPerDay: number } | null {
  let least: { repo: string; minutes: number; usdPerDay: number } | null = null;
  for (const l of averages.landers) {
    const hours = l.perTodo * l.landingHours;
    if (!(hours > 0)) continue;
    const usdPerDay = (24 / hours) * averages.usdPerTodo;
    if (!least || usdPerDay < least.usdPerDay) least = { repo: l.repo, minutes: Math.max(1, Math.round(l.landingHours * 60)), usdPerDay };
  }
  return least;
}

interface Ctx {
  p: CellProduct;
  /** The pace that holds it, dollars a day, or null. */
  perDay: number | null;
  /** The paced spend in the seven days to the moment scheduled, by when it fell, oldest first, and its sum (AFK-1946, AFK-3595). */
  window: { h: number; usd: number }[];
  windowUsd: number;
  /** Its overhead, dollars an hour, accruing whatever runs. */
  overheadPerHour: number;
  /** What its running Dos outside incidents spend an hour, accruing to the window. */
  spend: number;
  /** What all its running Dos spend an hour, incidents too: what it spends into its pool. */
  poolSpend: number;
  /** The pool it draws on, run forward, or null. */
  pool: PoolRun | null;
  /** When its first new work starts, once it has, and what held it before then. */
  firstStartH: number | null;
  firstHold: { kind: "pace" | "meter" | "account"; clause: string } | null;
  /** The starts its lanes' share is counted against (AFK-7090): today's, then the schedule's, from nothing at each midnight. */
  starts: ("roadmap" | "upkeep")[];
}

interface Item {
  t: ProjectedTodo;
  c: Ctx;
  row: string | null;
  incident: boolean;
  /** Its place in the order, then in the rows and upkeep. */
  at: number;
  /** The lane it takes its turn in, where its product has lanes (AFK-7090): a placed row's, or upkeep's. */
  lane: "roadmap" | "upkeep" | null;
}

/** What a slot holds: a todo's run before it lands, or its wake after. */
type Phase = "run" | "wake";

interface Run {
  item: Item;
  endH: number;
  /** New work, which may wait on you once it has run. */
  fresh: boolean;
  phase: Phase;
}

/** A todo landed and restarted, whose Do wakes into a free slot once one is (AFK-2471). */
interface Waking {
  item: Item;
  /** Due at its class's rest after `ownH`, where its forecast doesn't say otherwise (`wakeDue`). */
  dueH: number;
  /** When it landed and restarted, or its run ended where it lands nothing: what its rest runs from. */
  ownH: number;
  fresh: boolean;
}

/** A stopped product's window as `liftAt` reads it: its hours of spend, oldest first, and what it accrues an hour now. */
export interface StopWindow {
  window: readonly { h: number; usd: number }[];
  windowUsd: number;
  /** A week at its pace. */
  weekUsd: number;
  /** Its spend and overhead, dollars an hour. */
  perHour: number;
}

/**
 * When a stopped product's window may first fall under `weekUsd`, a week at
 * its pace (AFK-11366): the first hour of it whose roll-off takes the window
 * under, with what accrues until then at `perHour`, its spend and overhead
 * at `t`. Spend only falls as an hour rolls off, so a stop can lift at no
 * moment between roll-offs, and a look an hour stepped years of hours at a
 * low pace. Null where no hour in the window takes it under before a week on,
 * when what accrues from `t` begins to roll off too. Never at the moment it
 * stands at: an hour seeded at the window's very edge rolls off just after
 * `t`, not at it. It errs early rather than late, so a stop lifts at the
 * moment an hourly look would have lifted it.
 */
export function liftAt({ window, windowUsd, weekUsd, perHour }: StopWindow, t: number): number | null {
  let usd = windowUsd;
  for (const b of window) {
    const at = Math.max(b.h + WINDOW_HOURS, t + 2 * EPS);
    if (at >= t + WINDOW_HOURS) return null;
    usd -= b.usd;
    if (usd + perHour * (at - t) < weekUsd + 1e-6 * (1 + weekUsd)) return at;
  }
  return null;
}

/**
 * When a stopped product looks again (AFK-11366): the roll-off that may
 * lift its stop (`liftAt`), else a week on, when what accrues from `t`
 * begins to roll off too. Where its overhead alone fills the pace, a week on
 * lifts nothing, so only a roll-off that dips it under: null where none does.
 */
function stoppedLook(c: Ctx, t: number): number | null {
  const weekUsd = 7 * c.perDay!;
  const at = liftAt({ window: c.window, windowUsd: c.windowUsd, weekUsd, perHour: c.spend + c.overheadPerHour }, t);
  if (at !== null || c.overheadPerHour * 24 * 7 >= weekUsd - EPS) return at;
  return t + WINDOW_HOURS;
}

interface Placed {
  c: Ctx;
  row: string | null;
  startH: number;
  endH: number;
  underWay: boolean;
  spans: Segment[];
}

/**
 * Schedule a cell's work, every product it serves, and read off what each
 * product's Roadmap, Backlog and popover draw (AFK-1445). Keyed by product.
 *
 * It runs as the sweep does, at each moment something ends or clears:
 * - Rests that are due revive first, earliest first, into free slots: a
 *   rest on an Inbox item of the todo's own clears one median of its kind
 *   from now, one on a clock at its clock, one on a todo it needs once that
 *   is done, one on an install or a delivery its Do recorded once the
 *   place's slower landings would have reached it (AFK-3145), and any other
 *   after the median rest that ended in a wake. A revived Do runs for half
 *   its class's run, as does one running now. A Do woken after its landing
 *   is due beside them, at its restart's end and its rest after.
 * - Incidents next, then each free slot to the client lowest on live over
 *   weight, ties by the order. A start its product's pace holds
 *   (`paceHold`, over the last seven days) is passed over, as the sweep does.
 * - New work runs for its class's run: its slot time less its wake.
 * - Where its product lands (AFK-2471), a run that ends joins the queue of
 *   each repo's lander, first come first served, for its lander time there,
 *   in wall-clock hours (AFK-3122). Once the last has landed,
 *   the restart of the repo where its lander time is greatest runs, holding
 *   nothing, then its class's rests (AFK-3145), holding nothing, and its Do
 *   wakes for its class's wake. Where it lands nothing, its run is its whole
 *   slot time, it rests after it, and there is no wake.
 * - Then new work waits on you in the Inbox for its class's median count of
 *   question medians, holding no slot, and is done. A need on it is met
 *   then; one on an ask clears after the median ask; one on a ref that
 *   isn't open is met, and one on an open todo nothing schedules never is.
 * - Work landing now (`landings`) is at its place in its repo's queue: a
 *   running landing has a landing's time left less what has run, at least a
 *   minute, and every landing in flight holds its lander, scheduled or not.
 *   A todo landed since its Do started lands nothing more, and runs half its
 *   wake when it runs.
 */
export function projectCell(input: CellInput): Map<string, Projection> {
  const steps = cellSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * How long the schedules computing at once run, together, before they let
 * the server's thread go (AFK-3255, AFK-7200): well inside Q1's 50 ms, so a
 * request waits no longer than a slice behind them.
 */
export const PROJECTION_SLICE_MS = 10;

/** One schedule in flight, as the slicer runs it. */
type Sliced = { steps: Generator<void, Map<string, Projection>, void>; sliceMs: number; resolve: (out: Map<string, Projection>) => void; reject: (e: unknown) => void };

/**
 * The schedules in flight, oldest first, and whether a turn is due (AFK-7200).
 * On `globalThis`, so every bundle's copy of this module shares one budget.
 */
const slicer = (globalThis as unknown as { __afkProjectionSlicerV1?: { queue: Sliced[]; due: boolean } }).__afkProjectionSlicerV1 ??= {
  queue: [],
  due: false,
};

/**
 * `projectCell` with the thread let go between slices of its steps
 * (AFK-3255): the same schedule, step for step, for a caller on the
 * server's thread, where a schedule at the board's size is hundreds of
 * steps. Every schedule in flight shares one slice a turn of the event loop
 * (AFK-7200): a turn runs the oldest's steps, then the next one's, until
 * `sliceMs` has passed, then waits a turn (`setImmediate`), so a request or
 * a timer waiting runs between slices; an await on a settled promise would
 * let nothing in. Each schedule taking a slice of its own let N at once hold
 * the thread for N slices in one turn, since every immediate queued before
 * the turn runs in it. Oldest first, so the first asked is the first
 * answered, and none waits longer than it would behind the others in turn.
 * A schedule nobody wants any more, a tried pace the person has stepped past
 * (AFK-11366), is dropped once `signal` aborts: it leaves the queue at once,
 * its steps never run, and it rejects with the signal's reason.
 */
export function projectCellSliced(input: CellInput, sliceMs: number = PROJECTION_SLICE_MS, signal?: AbortSignal): Promise<Map<string, Projection>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const sliced: Sliced = { steps: cellSteps(input), sliceMs, resolve, reject };
    slicer.queue.push(sliced);
    signal?.addEventListener(
      "abort",
      () => {
        const at = slicer.queue.indexOf(sliced);
        if (at < 0) return;
        slicer.queue.splice(at, 1);
        reject(signal.reason);
      },
      { once: true },
    );
    if (!slicer.due) {
      slicer.due = true;
      setImmediate(sliceTurn);
    }
  });
}

/** One turn's slice: the oldest schedules' steps until the slice has passed. */
function sliceTurn() {
  const { queue } = slicer;
  const until = performance.now() + Math.min(...queue.map((s) => s.sliceMs));
  while (queue.length) {
    const head = queue[0];
    try {
      const step = head.steps.next();
      if (step.done) {
        queue.shift();
        head.resolve(step.value);
      }
    } catch (e) {
      queue.shift();
      head.reject(e);
    }
    if (performance.now() >= until) break;
  }
  if (queue.length) setImmediate(sliceTurn);
  else slicer.due = false;
}

/** `projectCell`'s work, a step at a time: it yields once before each moment it moves to, and returns the schedule. */
function* cellSteps(input: CellInput): Generator<void, Map<string, Projection>, void> {
  const now = ms(input.now);
  const cap = input.slots === null ? Number.POSITIVE_INFINITY : Math.max(0, input.slots);
  const weights = input.weights ?? new Map<string, number>();
  const open = new Set<string>();
  const asks = new Set<string>();
  for (const p of input.products) {
    for (const r of p.open) open.add(r);
    for (const r of p.asks ?? []) asks.add(r);
  }
  const klass = (it: Item) => classOf(it.t, it.c.p.averages);
  // What a running Do spends an hour of its slot time (AFK-1946): the gate weighs it at this too, as `burnPerHour` does.
  const spendOf = (it: Item) => burnOf(klass(it));
  const inOrder = (t: ProjectedTodo) => !t.waiting && !t.waitsUntil && !t.checking;
  // Slot time the open line gets, in hours from now, and back: a run lasts its running hours of it.
  const warp = warpOf(input.reserve ?? []);
  const runTo = (fromH: number, hours: number) => warp.wall(warp.line(fromH) + hours);

  // Each pool run forward from now (AFK-3144), shared by every product on it.
  const pools = new Map((input.pools ?? []).map((x) => [x.id, runPool(x, now)]));
  // Every todo once, under the first place it is found: an incident in a placed row is that row's.
  const ctxs = input.products.map(
    (p): Ctx => {
      // Each hour's spend is taken at its middle, inside the window now, so the window reads what the gate reads.
      const window = Object.entries(p.spentHours ?? {})
        .map(([at, usd]) => ({ h: Math.max((ms(at) - now) / HOUR + 0.5, -WINDOW_HOURS + EPS), usd }))
        .filter((b) => b.h <= 0 && b.usd > 0)
        .sort((a, b) => a.h - b.h);
      const windowUsd = window.reduce((n, b) => n + b.usd, 0);
      const pool = p.poolId ? (pools.get(p.poolId) ?? null) : null;
      return {
        p,
        perDay: p.pace.perDay,
        window,
        windowUsd,
        overheadPerHour: (p.overheadPerDay ?? 0) / 24,
        spend: 0,
        poolSpend: 0,
        pool,
        firstStartH: null,
        firstHold: null,
        starts: [...(p.lanes?.startedToday ?? [])],
      };
    },
  );
  const items = new Map<string, Item>();
  let seq = 0;
  const add = (t: ProjectedTodo, c: Ctx, row: string | null, lane: Item["lane"] = null) => {
    const had = items.get(t.ref);
    if (had) {
      had.incident ||= !!t.incident;
      return;
    }
    items.set(t.ref, { t, c, row, incident: !!t.incident, at: seq++, lane: c.p.lanes ? lane : null });
  };
  for (const c of ctxs) {
    for (const r of c.p.rows) if (r.placed) for (const t of r.todos) add(t, c, r.key, "roadmap");
    for (const t of c.p.upkeep ?? []) add(t, c, null, "upkeep");
    for (const t of c.p.incidents ?? []) add({ ...t, incident: true }, c, null);
    for (const t of c.p.elsewhere ?? []) add(t, c, null);
  }
  const order = input.order ?? input.products.flatMap((p) => p.order ?? []);
  const place = new Map(order.map((ref, i) => [ref, i]));
  for (const it of items.values()) it.at = place.get(it.t.ref) ?? order.length + it.at;

  // The landers (AFK-2471): when each product's repo is next free, in hours from now.
  const landers = (c: Ctx) => c.p.averages.landers;
  const freeAt = new Map<string, number>();
  const queue = (c: Ctx, repo: string) => `${c.p.productId} ${repo}`;
  const ctxOf = new Map(ctxs.map((c) => [c.p.productId, c]));
  /**
   * Take the lander for `hours` from `fromH`, behind whatever is ahead of it,
   * and say when it lands. Its hours are wall-clock (AFK-3122): the reserve
   * keeps back the slot time later work runs in, not the lander's.
   */
  const takeLander = (key: string, fromH: number, hours: number) => {
    const end = Math.max(fromH, freeAt.get(key) ?? 0) + hours;
    freeAt.set(key, end);
    return end;
  };
  // Work landing now: where each scheduled todo's landings end, and its restart after. Every landing in flight holds its lander.
  const landingNow = new Map<string, number>();
  // When each todo landed, in hours from now, or its run ended where it lands nothing (AFK-3166): what a "proves after" ref waits for.
  const landedAt = new Map<string, number>();
  const landedNow = new Set<string>();
  for (const l of input.landings ?? []) {
    const c = ctxOf.get(l.productId);
    // A product with no landing record lands nothing, landing now or not.
    if (!c || !landers(c).length) continue;
    const key = `${l.productId} ${l.ref}`;
    if (l.state === "landed") {
      landedNow.add(key);
      landedAt.set(l.ref, 0);
      continue;
    }
    const fig = landers(c).find((x) => x.repo === l.repo);
    const restart = fig?.restartHours ?? 0;
    let endH = 0;
    if (!l.pushed) {
      const ran = l.state === "running" && l.startedAt ? Math.max(now - ms(l.startedAt), 0) / HOUR : 0;
      endH = takeLander(queue(c, l.repo), 0, fig ? Math.max(fig.landingHours - ran, 1 / 60) : 0);
    }
    landingNow.set(key, Math.max(landingNow.get(key) ?? 0, endH + restart));
  }
  const lands = (it: Item) => landers(it.c).length > 0 && !landedNow.has(`${it.c.p.productId} ${it.t.ref}`);
  // A todo's wake, out of its slot time, where its product lands; kept to at most half of it, so its run never vanishes.
  const wakeOf = (it: Item) => (landers(it.c).length ? Math.min(klass(it).wakeHours, klass(it).runHours / 2) : 0);
  const runOf = (it: Item) => klass(it).runHours - wakeOf(it);

  const placed = new Map<string, Placed>();
  const running: Run[] = [];
  const pending: Item[] = [];
  const resting: Item[] = [];
  /** Dos resting now, on a rest or a recorded wait of their own: each keeps it, landed or not, and takes no forecast after (AFK-4135). */
  const restedOwn = new Set<Item>();
  const waking: Waking[] = [];
  const closing: { ref: string; atH: number }[] = [];
  const doneAt = new Map<string, number>();
  const liveByClient = new Map<string, number>();
  let t = 0;

  const placeOf = (it: Item, startH: number, underWay: boolean) => {
    let s = placed.get(it.t.ref);
    if (!s) placed.set(it.t.ref, (s = { c: it.c, row: it.row, startH, endH: startH, underWay, spans: [] }));
    return s;
  };
  const startRun = (it: Item, fromH: number, hours: number, fresh: boolean, phase: Phase) => {
    const endH = runTo(fromH, hours);
    const s = placed.get(it.t.ref)!;
    s.spans.push({ kind: "work", fromH, toH: endH });
    s.endH = endH;
    running.push({ item: it, endH, fresh, phase });
    const client = it.c.p.clientId;
    liveByClient.set(client, (liveByClient.get(client) ?? 0) + 1);
    it.c.poolSpend += spendOf(it);
    if (!it.incident) it.c.spend += spendOf(it);
  };
  // Tier-1 upkeep (AFK-3084): one per client past the guard while none of its is in flight, the gate rebuilt as one is done.
  const tierRows = input.tierOne ?? [];
  const tierRefs = new Set(tierRows.map((r) => r.ref));
  const tierFlying = new Set<string>();
  const gateOf = (): TierOneGate =>
    tierOneGate(
      tierRows.filter((r) => !doneAt.has(r.ref)).map((r) => ({ ...r, todoId: r.ref })),
      tierFlying,
    );
  let gate = gateOf();
  const done = (ref: string, at: number) => {
    doneAt.set(ref, at);
    if (tierFlying.delete(ref) || tierRefs.has(ref)) gate = gateOf();
  };
  // Its waits on you, once nothing of it is left to run: new work's class's median count of them, each a median question.
  const finish = (it: Item, fresh: boolean) => {
    const waits = fresh ? klass(it).waitsPerTodo * it.c.p.averages.inboxHours.question : 0;
    const s = placed.get(it.t.ref)!;
    s.endH = t + waits;
    if (waits > 0) {
      s.spans.push({ kind: "you", fromH: t, toH: s.endH });
      closing.push({ ref: it.t.ref, atH: s.endH });
    } else done(it.t.ref, t);
  };
  /**
   * The rest a todo takes after it lands (AFK-11673), or after its run where
   * its product lands nothing (AFK-3145): its class's rests after landing,
   * or its whole rests where nothing lands, holding no slot and drawn as
   * nothing running. A step of its own, so a todo's own forecast can stand
   * in for its class's figure (AFK-3166).
   */
  const restAfter = (it: Item) => {
    const k = klass(it);
    return (landers(it.c).length ? (k.restsAfterLandingHours ?? k.restsHours) : k.restsHours) ?? 0;
  };
  // Landed and restarted at `dueH`: it rests, and its Do then wakes into a free slot.
  const landedBy = (it: Item, fromH: number, dueH: number, fresh: boolean, restH = 0, landedH = dueH) => {
    const s = placed.get(it.t.ref)!;
    s.spans.push({ kind: "landing", fromH, toH: dueH });
    s.endH = dueH + restH;
    landedAt.set(it.t.ref, landedH);
    waking.push({ item: it, dueH: dueH + restH, ownH: dueH, fresh });
  };
  // A run that ended now: it lands through each of its product's landers, or, with nothing left to land, is finished.
  const ended = (it: Item, fresh: boolean, phase: Phase) => {
    if (phase === "wake") return finish(it, fresh);
    // Where its product lands nothing, it rests after its run, then is done: its wake is nothing.
    if (!landers(it.c).length && (restAfter(it) > EPS || it.t.forecast)) {
      placed.get(it.t.ref)!.endH = t + restAfter(it);
      landedAt.set(it.t.ref, t);
      waking.push({ item: it, dueH: t + restAfter(it), ownH: t, fresh });
      return;
    }
    if (!lands(it)) return finish(it, fresh);
    let landed = t;
    let most = -1;
    let restart = 0;
    for (const l of landers(it.c)) {
      const hours = l.perTodo * l.landingHours;
      landed = Math.max(landed, takeLander(queue(it.c, l.repo), t, hours));
      if (hours > most) [most, restart] = [hours, l.restartHours];
    }
    landedBy(it, t, landed + restart, fresh, restAfter(it), landed);
  };
  const begin = (it: Item, hours: number, fresh: boolean, phase: Phase) => {
    if (hours > EPS) startRun(it, t, hours, fresh, phase);
    else ended(it, fresh, phase);
  };

  const underWayOf = (x: ProjectedTodo) => x.underWay ?? (x.startedAt && ms(x.startedAt) < now ? "running" : undefined);
  /** What is left of it when it next runs, under way: half its run, or half its wake once it has landed. */
  const halfLeft = (it: Item): [number, Phase] => (lands(it) || !landers(it.c).length ? [runOf(it) / 2, "run"] : [wakeOf(it) / 2, "wake"]);
  for (const it of [...items.values()].sort((a, b) => a.at - b.at)) {
    if (!inOrder(it.t)) continue;
    const dueH = landingNow.get(`${it.c.p.productId} ${it.t.ref}`);
    if (dueH !== undefined) {
      placeOf(it, 0, true);
      landedBy(it, 0, dueH, false, restAfter(it));
      continue;
    }
    const state = underWayOf(it.t);
    if (state === "running") {
      placeOf(it, 0, true);
      const [hours, phase] = halfLeft(it);
      begin(it, hours, false, phase);
    } else if (state === "resting") {
      resting.push(it);
      restedOwn.add(it);
    } else pending.push(it);
  }

  const met = (need: string, it: Item, at: number) => {
    const done = doneAt.get(need);
    if (done !== undefined) return done <= at + EPS;
    if (asks.has(need)) return at >= it.c.p.averages.inboxHours.ask - EPS;
    return !open.has(need);
  };
  const needsMet = (it: Item, at: number) => (it.t.needs ?? []).every((n) => met(n, it, at));
  const askNeeded = (it: Item) => (it.t.needs ?? []).some((n) => asks.has(n));
  // A rest clears on its Inbox item, its clock, what it needs, or the install or delivery it recorded; with no reason the record names, after the median rest.
  // Fixed for each item, so worked out once: a step asks it of every rest, more than once (AFK-3255).
  const dueOf = new Map<Item, number>();
  const restDue = (it: Item) => {
    let due = dueOf.get(it);
    if (due === undefined) dueOf.set(it, (due = restDueOf(it)));
    return due;
  };
  const restDueOf = (it: Item) => {
    const a = it.c.p.averages;
    const clock = it.t.restUntil ? Math.max((ms(it.t.restUntil) - now) / HOUR, 0) : null;
    const named = it.t.inbox || clock !== null || (it.t.needs ?? []).some((n) => open.has(n));
    if (named) return Math.max(it.t.inbox ? a.inboxHours.question : 0, clock ?? 0);
    return it.t.waitsOn ? arrivalLeft(a, it.t.waitsOn) : a.restHours;
  };
  /**
   * What is left of a recorded wait for an install or a delivery (AFK-3145):
   * over the place's landings that took longer than it has waited, the
   * median of what they took past that, since a wait still standing is in
   * that slow tail. At least the median rest, and the median rest where no
   * landing took that long or the place has no record.
   */
  const arrivalLeft = (a: ScheduleAverages, wait: { place: string; since: string | null }) => {
    const waited = wait.since ? Math.max((now - ms(wait.since)) / HOUR, 0) : 0;
    const left = median((a.arrivals?.[wait.place] ?? []).filter((h) => h > waited).map((h) => h - waited));
    return Math.max(left ?? a.restHours, a.restHours);
  };
  /**
   * When a todo landed and restarted wakes (AFK-3166). Its "proves after"
   * refs hold it until each has landed: a ref not open is met, and so is one
   * the schedule never places, which nothing would land. Where its forecast
   * names an anchor, a window or an event, its rest runs from the later of
   * its own landing and its refs': the anchor's median arrival, then the
   * window, or the event's next occurrence after that. Its class's rest
   * otherwise, and where the forecast names a place or event with no
   * record. Infinite while a ref it waits for hasn't landed. A Do resting now
   * on a rest or a recorded wait of its own has waited what its forecast
   * names in that, landed or not, so it takes its class's rest alone
   * (AFK-4135).
   */
  const wakeDue = (w: Waking): number => {
    const f = w.item.t.forecast;
    if (!f || restedOwn.has(w.item)) return w.dueH;
    let from = w.ownH;
    for (const ref of f.provesAfter) {
      const at = landedAt.get(ref) ?? doneAt.get(ref);
      if (at !== undefined) from = Math.max(from, at);
      else if (open.has(ref) && items.has(ref)) return Number.POSITIVE_INFINITY;
    }
    const own = forecastRest(w.item, f, from);
    return own === null ? Math.max(w.dueH, from) : from + own;
  };
  /**
   * An anchor's median arrival: its place's hours, or every place's under it
   * merged, as a delivery's target takes each repo's commits. Fixed for a
   * product's averages, so worked out once a computation (AFK-7200): a step
   * asks it of every waking Do, three times.
   */
  const anchorArrivals = new Map<ScheduleAverages, Map<string, number | null>>();
  const anchorArrival = (a: ScheduleAverages, anchor: string): number | null => {
    let byAnchor = anchorArrivals.get(a);
    if (!byAnchor) anchorArrivals.set(a, (byAnchor = new Map()));
    let m = byAnchor.get(anchor);
    if (m === undefined) {
      const arrivals = a.arrivals ?? {};
      const hours = arrivals[anchor] ?? Object.entries(arrivals).flatMap(([k, xs]) => (k.startsWith(`${anchor} `) ? xs : []));
      byAnchor.set(anchor, (m = median([...hours])));
    }
    return m;
  };
  /** A forecast's rest from `fromH`, or null where it names nothing the record can time. */
  const forecastRest = (it: Item, f: TodoForecast, fromH: number): number | null => {
    if (f.anchor === null && f.windowHours === null && f.event === null) return null;
    let arrival = 0;
    if (f.anchor !== null) {
      const m = anchorArrival(it.c.p.averages, f.anchor);
      if (m === null) return null;
      arrival = m;
    }
    if (f.windowHours !== null) return arrival + f.windowHours;
    if (f.event === null) return arrival;
    const timing = it.c.p.events?.[f.event];
    const next = timing ? nextOccurrence(timing, now + (fromH + arrival) * HOUR) : null;
    return next === null ? null : Math.max((next - now) / HOUR - fromH, arrival);
  };
  const youOf = (it: Item) => {
    const a = it.c.p.averages;
    const to = Math.max(it.t.inbox ? a.inboxHours.question : 0, askNeeded(it) ? a.inboxHours.ask : 0);
    return to > 0 ? to : null;
  };

  // The window (AFK-1946, AFK-3595): the last seven days' paced spend, as
  // the gate reads it. Each hour of spend rolls off 168 hours after it fell; a running
  // Do accrues at its live burn over the slot time it gets, and overhead at
  // its rate around the clock, so overhead is never taken off twice.
  const todayEnds = input.todayEnds ? ms(input.todayEnds) : Math.ceil((now + 1) / DAY) * DAY;
  const roll = (c: Ctx) => {
    while (c.window.length && c.window[0].h <= t - WINDOW_HOURS + EPS) c.windowUsd -= c.window.shift()!.usd;
    if (!c.window.length) c.windowUsd = 0;
  };
  const accrue = (to: number) => {
    while (t < to - EPS) {
      const until = Math.min(to, Math.floor(t + 1 + EPS));
      // Burn over wall-clock time (AFK-3144): the line runs in its share of a slot's time, and later work spends the rest.
      const into = new Map<PoolRun, number>();
      for (const c of ctxs) {
        const usd = c.spend * (until - t) + c.overheadPerHour * (until - t);
        if (usd > 0) {
          c.window.push({ h: (t + until) / 2, usd });
          c.windowUsd += usd;
        }
        if (c.pool) into.set(c.pool, (into.get(c.pool) ?? 0) + (c.poolSpend + c.overheadPerHour) * (until - t));
      }
      for (const pool of pools.values()) pool.spend(t, (into.get(pool) ?? 0) + (pool.pool.othersPerHour ?? 0) * (until - t), until);
      t = until;
      for (const c of ctxs) roll(c);
    }
    t = Math.max(t, to);
  };
  const stopped = (c: Ctx) => c.perDay !== null && c.windowUsd >= 7 * c.perDay - EPS;
  const paceLine = (it: Item) =>
    paceHold({
      perDay: it.c.perDay,
      sevenDaysUsd: it.c.windowUsd,
      incidentWeekUsd: it.c.p.incidentWeekUsd ?? 0,
      incident: it.incident,
    });
  // What holds a new start, as admission meets them: its pace, then its pool, never an incident's, and the guard never one tier-1 todo per client.
  const holdOf = (it: Item): { kind: "pace" | "meter" | "account"; clause: string } | null => {
    const line = paceLine(it);
    if (line !== null) return { kind: "pace", clause: line };
    if (it.incident || !it.c.pool) return null;
    const pool = it.c.pool.hold(t);
    if (!pool) return null;
    if (pool.kind === "meter" && gate.past(it.t.ref)) return null;
    return { kind: pool.kind, clause: it.c.pool.clause(pool, it.c.p.clientName ?? "This client", t) };
  };
  const held = (it: Item) => {
    const why = holdOf(it);
    if (why && it.c.firstStartH === null) it.c.firstHold ??= why;
    return why !== null;
  };
  const started = (it: Item) => {
    it.c.firstStartH ??= t;
    if (it.lane && !it.incident) it.c.starts.push(it.lane);
    // Its spend counts against its pool's room from now, as the guard counts a start the sweep makes (AFK-11735).
    it.c.pool?.started(it.t.ref, t);
    if (tierRefs.has(it.t.ref)) {
      tierFlying.add(it.t.ref);
      gate.started(it.t.ref);
    }
  };

  /**
   * What can start now, each product's in the turns its lanes take now
   * (AFK-7090): the sweep rebuilds its interleave at every tick from what can
   * start, so a todo whose need was met since takes its lane's next turn
   * rather than its place in the order read at now. Each product's todos keep
   * the places its own held in `list`, so the clients' shares meet the same
   * products in the same places. Where the share counts today's starts, at
   * now this is the order the sweep reads.
   */
  const inTurn = (list: Item[]): Item[] => {
    if (!ctxs.some((c) => c.p.lanes)) return list;
    const out = [...list];
    for (const c of ctxs) {
      const lanes = c.p.lanes;
      if (!lanes) continue;
      const places: number[] = [];
      const roadmap: Item[] = [];
      const upkeep: Item[] = [];
      list.forEach((it, i) => {
        if (it.c !== c || it.lane === null || it.incident) return;
        places.push(i);
        (it.lane === "roadmap" ? roadmap : upkeep).push(it);
      });
      if (roadmap.length === 0 || upkeep.length === 0) continue;
      interleave(roadmap, upkeep, lanes.share, startsTaken(c.starts, lanes.share)).forEach((it, k) => (out[places[k]] = it));
    }
    return out;
  };
  let dayEndH = (todayEnds - now) / HOUR;

  for (let guard = 0; guard < 200_000; guard++) {
    yield;
    const free = () => cap - running.length;
    // Rests that are due first, and Dos woken after landing, earliest due first: work in flight that gave its slot up.
    const due = [
      ...resting.filter((it) => t >= restDue(it) - EPS && needsMet(it, t)).map((it) => ({ it, dueH: restDue(it), wake: null as Waking | null })),
      ...waking.filter((w) => t >= wakeDue(w) - EPS).map((w) => ({ it: w.item, dueH: wakeDue(w), wake: w as Waking | null })),
    ].sort((a, b) => a.dueH - b.dueH || a.it.at - b.it.at);
    for (const { it, wake } of due) {
      if (wake) {
        // A wake of nothing needs no slot.
        if (wakeOf(it) > EPS && free() <= 0) continue;
        waking.splice(waking.indexOf(wake), 1);
        begin(it, wakeOf(it), wake.fresh, "wake");
        continue;
      }
      if (free() <= 0) continue;
      resting.splice(resting.indexOf(it), 1);
      const s = placeOf(it, 0, true);
      const you = youOf(it);
      if (you !== null) s.spans.push({ kind: "you", fromH: 0, toH: you });
      const [hours, phase] = halfLeft(it);
      begin(it, hours, false, phase);
    }
    // A new day counts its lanes' starts from nothing, as the sweep's does.
    while (t >= dayEndH - EPS) {
      for (const c of ctxs) c.starts = [];
      dayEndH += 24;
    }
    // Incidents, then each free slot by the clients' shares, each held by its product's pace.
    const startable = inTurn(pending.filter((it) => needsMet(it, t)));
    for (const it of startable.filter((x) => x.incident)) {
      if (free() <= 0) break;
      if (held(it)) continue;
      pending.splice(pending.indexOf(it), 1);
      placeOf(it, t, false);
      started(it);
      begin(it, runOf(it), true, "run");
    }
    const waiting = shareQueue(
      startable.filter((x) => !x.incident),
      (x) => x.c.p.clientId,
      weights,
    );
    while (free() > 0 && waiting.size > 0) {
      const next = waiting.take(liveByClient)!;
      if (held(next)) continue;
      pending.splice(pending.indexOf(next), 1);
      placeOf(next, t, false);
      started(next);
      begin(next, runOf(next), true, "run");
    }

    // The next moment anything can change.
    const times: number[] = [...running.map((r) => r.endH), ...closing.map((x) => x.atH), ...waking.map(wakeDue)];
    for (const it of resting) times.push(restDue(it));
    for (const it of [...pending, ...resting]) if (askNeeded(it)) times.push(it.c.p.averages.inboxHours.ask);
    // A stopped product's next chance is the roll-off that may lift its stop (`stoppedLook`).
    for (const c of ctxs) {
      if (!stopped(c) || !pending.some((it) => it.c === c && needsMet(it, t))) continue;
      const at = stoppedLook(c, t);
      if (at !== null) times.push(at);
    }
    // A pool that holds startable work is looked at again at its next reset or reading, and each quarter hour as its weeks catch up.
    for (const pool of pools.values()) {
      if (!pending.some((it) => it.c.pool === pool && !it.incident && needsMet(it, t))) continue;
      const why = pool.hold(t);
      // A wholly held pool waits for a member to come back; only the guard lifts as the weeks catch up.
      if (why) times.push(...(why.kind === "meter" ? [t + 0.25] : []), ...pool.events(t));
    }
    const next = Math.min(...times.filter((x) => x > t + EPS));
    if (!Number.isFinite(next)) break;
    accrue(next);
    running.sort((a, b) => a.endH - b.endH || (a.item.t.ref < b.item.t.ref ? -1 : 1));
    while (running.length && running[0].endH <= t + EPS) {
      const { item, fresh, phase } = running.shift()!;
      const client = item.c.p.clientId;
      liveByClient.set(client, (liveByClient.get(client) ?? 1) - 1);
      item.c.poolSpend -= spendOf(item);
      if (!item.incident) item.c.spend -= spendOf(item);
      ended(item, fresh, phase);
    }
    for (let i = closing.length - 1; i >= 0; i--) {
      if (closing[i].atH <= t + EPS) {
        done(closing[i].ref, closing[i].atH);
        closing.splice(i, 1);
      }
    }
  }

  // To the minute (AFK-3082), so a read recomputed a moment later says the same, and a remembered answer's ETag holds.
  const at = (h: number) => new Date(Math.floor((now + h * HOUR) / MINUTE) * MINUTE).toISOString();
  const out = new Map<string, Projection>();
  for (const c of ctxs) {
    const p = c.p;
    const k = (x: ProjectedTodo) => classOf(x, p.averages);
    const todos: Record<string, TodoProjection> = {};
    for (const [ref, s] of placed) {
      if (s.c !== c) continue;
      const spans = [...s.spans].sort((a, b) => a.fromH - b.fromH);
      const work = spans.filter((x) => x.kind === "work");
      todos[ref] = {
        ref,
        row: s.row,
        startH: s.startH,
        youFromH: work.length ? work[work.length - 1].toH : s.endH,
        endH: s.endH,
        startsAt: at(s.startH),
        endsAt: at(s.endH),
        underWay: s.underWay,
        spans,
      };
    }
    // Work its order holds that never starts with every slot it could have: the cell runs nothing, or nothing of it.
    const mineLeft = [...pending, ...resting, ...waking.map((w) => w.item)].filter((it) => it.c === c && it.row !== null);
    const stalled = mineLeft.some((it) => needsMet(it, t));
    const blocked = new Set(mineLeft.map((it) => it.t.ref));
    let roadmapEnd = 0;
    for (const x of Object.values(todos)) if (x.row !== null) roadmapEnd = Math.max(roadmapEnd, x.endH);
    const runOutH = stalled ? null : roadmapEnd;
    const slotsFor = Number.isFinite(cap) ? Math.max(cap, 1) : Number.POSITIVE_INFINITY;

    const usdOf = (ts: readonly ProjectedTodo[]) => ts.filter(inOrder).reduce((a, x) => a + k(x).usd, 0);
    const rows = p.rows.map((r): RowProjection => {
      const mine = r.todos.map((x) => todos[x.ref]).filter(Boolean);
      const runningNow = r.todos.some((x) => underWayOf(x) === "running" && inOrder(x));
      const beganBefore = r.beganBefore ?? mine.some((x) => x.underWay);
      const waits = r.todos.flatMap((x): RowProjection["waits"] =>
        x.waitsUntil
          ? [{ ref: x.ref, until: x.waitsUntil }]
          : x.checking && !x.waiting
            ? [{ ref: x.ref, until: null, checking: true as const }]
            : blocked.has(x.ref) || x.waiting
              ? [{ ref: x.ref, until: null }]
              : [],
      );
      const usd = usdOf(r.todos);
      const run = r.todos.filter(inOrder).reduce((a, x) => a + k(x).runHours, 0);
      const ran = Math.min(slotsFor, Math.max(r.todos.length, 1));
      const from = runOutH ?? roadmapEnd;
      const toH = Math.max(runTo(from, run / ran), from + (c.perDay ? usd / (c.perDay / 24) : 0));
      return {
        key: r.key,
        placed: r.placed,
        usd: Math.round(usd),
        beganBefore,
        runningNow,
        segments: r.placed ? bar(mine, beganBefore) : [],
        waits,
        ifPlacedLast: r.placed || !usd ? null : { fromH: from, toH },
      };
    });

    const startsBefore = (limit: number) =>
      Object.values(todos)
        .filter((x) => now + x.startH * HOUR < limit)
        .sort((a, b) => a.startH - b.startH || (a.ref < b.ref ? -1 : 1))
        .map((x) => x.ref);
    out.set(p.productId, {
      now: new Date(now).toISOString(),
      rows,
      todos,
      runOutH,
      runOutAt: runOutH === null ? null : at(runOutH),
      // The week ends with the sixth day after today (AFK-3082), as Backlog's horizon does, not to the millisecond.
      horizons: { today: startsBefore(todayEnds), week: startsBefore(todayEnds + 6 * DAY) },
      upkeepUsd: Math.round(usdOf(p.upkeep ?? [])),
      poolHold:
        c.firstHold && (c.firstStartH === null || c.firstStartH > EPS)
          ? { ...c.firstHold, untilAt: c.firstStartH === null ? null : at(c.firstStartH) }
          : null,
    });
  }
  return out;
}

/**
 * Stretches as the Roadmap draws them (AFK-3147), from `lo` to `hi`: work
 * wherever any span of work or landing covers it, and nothing running
 * between, where a todo waits on you, rests or waits its turn. Landing is
 * counted in every date but drawn as the work it finishes.
 */
export function drawn(spans: readonly Segment[], lo: number, hi: number): Stretch[] {
  const working = spans.filter((s) => (s.kind === "work" || s.kind === "landing") && s.toH > s.fromH);
  const cuts = [...new Set([lo, hi, ...working.flatMap((s) => [s.fromH, s.toH])])].filter((c) => c >= lo && c <= hi).sort((a, b) => a - b);
  const out: Stretch[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    if (b <= a) continue;
    const kind = working.some((s) => s.fromH <= a && s.toH >= b) ? "work" : "idle";
    const last = out[out.length - 1];
    if (last && last.kind === kind && last.toH === a) last.toH = b;
    else out.push({ kind, fromH: a, toH: b });
  }
  return out;
}

/** A row's bar from its todos' stretches. A row that began before now starts its bar at now. */
function bar(todos: TodoProjection[], beganBefore: boolean): Stretch[] {
  if (!todos.length) return [];
  const lo = beganBefore ? 0 : Math.min(...todos.map((x) => x.startH));
  const hi = Math.max(...todos.map((x) => x.endH));
  return drawn(todos.flatMap((x) => x.spans), lo, hi);
}

/* ---- the reserve for work filed later (AFK-1474) ---- */

/** The share of a cell's live Do-hours in a window `h` hours long that went to todos filed after it began. */
export interface ReserveShare {
  h: number;
  share: number;
}

/** The window lengths the reserve is read at, in hours: from an hour to a week, within the 14 days. */
export const RESERVE_HOURS = [1, 2, 3, 4, 6, 8, 12, 18, 24, 36, 48, 72, 96, 120, 144, 168] as const;

/** At most this share of a slot's time is ever kept back, so the line always moves. */
const MOST_KEPT = 0.95;

/**
 * The share of slot time work filed later took, at each window length
 * (AFK-1474): over every window of that length starting on the hour in the
 * 14 days to `to`, the live Do-hours that went to todos filed after the
 * window began, over all the live Do-hours in them. A cell's Dos on every
 * product it serves are handed in, since new work from any of them takes its
 * slots. None where nothing was live.
 */
export function reserveFrom(stretches: readonly LiveStretch[], to: string, hours: readonly number[] = RESERVE_HOURS): ReserveShare[] {
  const end = ms(to);
  const from = end - 14 * DAY;
  const out: ReserveShare[] = [];
  // Each stretch parsed once, not once a window length (AFK-6139).
  const parsed = stretches.map((x) => ({ a: Math.max(ms(x.from), from), b: Math.min(ms(x.to), end), filed: ms(x.filedAt) }));
  for (const h of hours) {
    const len = h * HOUR;
    const last = Math.floor((end - len - from) / HOUR);
    if (last < 0) continue;
    let all = 0;
    let later = 0;
    for (const { a, b, filed } of parsed) {
      if (b <= a) continue;
      // The windows [s, s + len) it overlaps: s > a - len and s < b.
      const lo = Math.max(0, Math.floor((a - len - from) / HOUR) + 1);
      const hi = Math.min(last, Math.ceil((b - from) / HOUR) - 1);
      for (let k = lo; k <= hi; k++) {
        const s = from + k * HOUR;
        const o = Math.min(b, s + len) - Math.max(a, s);
        if (o <= 0) continue;
        all += o;
        if (filed > s) later += o;
      }
    }
    if (all > 0) out.push({ h, share: later / all });
  }
  return out;
}

/** The live Do-hours in the 14 days to `to` (AFK-3122), each stretch cut to them. */
export function liveHoursFrom(stretches: readonly LiveStretch[], to: string): number {
  const end = ms(to);
  const from = end - 14 * DAY;
  let hours = 0;
  for (const x of stretches) hours += Math.max(0, Math.min(ms(x.to), end) - Math.max(ms(x.from), from)) / HOUR;
  return hours;
}

/**
 * The slots a cell runs at (AFK-3122): what its Dos filled over the 14 days,
 * their live hours over 14 × 24, rounded down, at least 1 and never above
 * its count. The backtest that chose it ran at a whole 3 where the record
 * read about 3.5, and a fraction left in would admit a run while any of it
 * is free, as rounding up. With no record, or no count, the count.
 */
export function usedSlots(count: number | null, liveHours: number): number | null {
  if (count === null || !(liveHours > 0)) return count;
  return Math.min(count, Math.max(1, Math.floor(liveHours / (14 * 24) + EPS)));
}

/**
 * The slots a Kubernetes-placed cell runs at (AFK-2627), where the scheduler
 * is the queue and no budget says it: over each hour of the 14 days to `to`
 * in which a Do waited in the cell, the Dos running there on average (live
 * less waiting), and the median of those hours, rounded down and at least 1.
 * The hours nothing waited say only what work there was, not what the cell
 * holds, so they are left out. Null with no such hour.
 */
export function queueSlotsFrom(live: readonly LiveStretch[], waits: readonly { from: string; to: string }[], to: string): number | null {
  const end = ms(to);
  const start = end - 14 * DAY;
  const n = Math.ceil((end - start) / HOUR);
  // Each stretch's overlap with each hour it spans, added up by hour in the
  // stretches' order: parsed once and visited only in its own hours. Read
  // hour by hour over every stretch, as it was, a hub's 1,753 waits and its
  // Dos' live stretches held a new leader's thread 948 ms (AFK-6139).
  const byHour = (xs: readonly { from: string; to: string }[]) => {
    const sums = new Float64Array(n);
    for (const x of xs) {
      const f = ms(x.from);
      const t = ms(x.to);
      const lo = Math.max(0, Math.floor((f - start) / HOUR));
      const hi = Math.min(n - 1, Math.ceil((t - start) / HOUR) - 1);
      for (let k = lo; k <= hi; k++) {
        const a = start + k * HOUR;
        sums[k] += Math.max(0, Math.min(t, a + HOUR) - Math.max(f, a));
      }
    }
    return sums;
  };
  const waiting = byHour(waits);
  const running = byHour(live);
  const hours: number[] = [];
  for (let k = 0; k < n; k++) {
    if (waiting[k] <= 0) continue;
    hours.push(Math.max(0, running[k] - waiting[k]) / HOUR);
  }
  if (hours.length === 0) return null;
  hours.sort((x, y) => x - y);
  const mid = hours.length / 2;
  const median = hours.length % 2 ? hours[Math.floor(mid)] : (hours[mid - 1] + hours[mid]) / 2;
  return Math.max(1, Math.floor(median + EPS));
}

/**
 * The open line's slot time by each hour ahead, and back (AFK-1474): what
 * is left of a slot's time by `h` once the share for a window of that length
 * is kept back, `h × (1 − share)`, joined straight between the lengths
 * measured. The measure falls as windows lengthen past the work open at
 * their start, so between two lengths the share kept back is held at most
 * the largest measured, and past the longest the line gets what is left at
 * it. With none measured, every hour is the line's.
 */
function warpOf(reserve: readonly ReserveShare[]): { line(h: number): number; wall(x: number): number } {
  const kept = [...reserve].filter((r) => r.h > 0).sort((a, b) => a.h - b.h);
  if (!kept.length) return { line: (h) => h, wall: (x) => x };
  const share = (r: ReserveShare) => Math.min(Math.max(r.share, 0), MOST_KEPT);
  const least = 1 - Math.max(...kept.map(share));
  const hs = [0];
  const xs = [0];
  for (const r of kept) {
    const dh = r.h - hs[hs.length - 1];
    const x = xs[xs.length - 1];
    const slope = Math.min(Math.max((r.h * (1 - share(r)) - x) / dh, least), 1);
    hs.push(r.h);
    xs.push(x + slope * dh);
  }
  const tail = Math.max(1 - share(kept[kept.length - 1]), least);
  const n = hs.length - 1;
  const seg = (v: number, at: number[]) => {
    let i = 0;
    while (i < n - 1 && v > at[i + 1]) i++;
    return i;
  };
  return {
    line(h) {
      if (h >= hs[n]) return xs[n] + (h - hs[n]) * tail;
      const i = seg(h, hs);
      return xs[i] + ((h - hs[i]) * (xs[i + 1] - xs[i])) / (hs[i + 1] - hs[i]);
    },
    wall(x) {
      if (x >= xs[n]) return hs[n] + (x - xs[n]) / tail;
      const i = seg(x, xs);
      return hs[i] + ((x - xs[i]) * (hs[i + 1] - hs[i])) / (xs[i + 1] - xs[i]);
    },
  };
}

/* ---- the averages, cached per product ---- */

const AVERAGES_TTL_MS = HOUR;
/** How long past its keep a good reading is still answered while its refreshes fail (AFK-4084). */
const STALE_MAX_MS = HOUR;
/** How long a failed read answers, where nothing good is kept, before the next caller reads again. */
const FAILED_FOR_MS = MINUTE;

/** A reading kept per key: the last good one, the read under way, and the last failure (AFK-4084). */
interface Kept<T> {
  good: { at: number; value: T } | null;
  flight: Promise<T> | null;
  failed: { at: number; error: unknown } | null;
}

/**
 * On `globalThis`, as the read memo is (Verification standard 2.15): the
 * sweep's bundle and a route's each load this module, and each read every
 * product's averages cold again; an invalidation in one now reaches both.
 */
const kept = globalThis as unknown as {
  __afkProjectionAveragesV2?: Map<string, Kept<Averages>>;
  __afkCellUseV2?: Map<string, Kept<CellUse>>;
  __afkProjectionForgotten?: Map<string, number>;
};
const cache = (kept.__afkProjectionAveragesV2 ??= new Map());

/**
 * Each key's reading from `map`, kept an hour (AFK-4084). Past that, the
 * last good reading is still answered at once while one refresh runs behind
 * it, so only a caller with nothing good kept waits on the store. That
 * refresh runs outside the caller's request and its count (AFK-5795): the
 * caller waits on none of it, so none of its statements are the caller's,
 * nor queue as the caller's. A refresh that fails is logged and keeps the good reading, for at most an hour past
 * its keep: after that the failure reaches the caller, rather than a reading
 * that keeps failing hiding behind an old one for as long as it fails. With
 * nothing good kept, a failure answers every caller for a minute before the
 * next one reads again, so a statement that runs into the timeout isn't
 * started again by each reader at once. The keys due a read are read
 * together, in one call of `read`. A reading is as old as `atOf` says, where
 * given, since one the store kept (AFK-5795) was read before this call.
 */
function keptReads<T>(
  map: Map<string, Kept<T>>,
  keys: Iterable<string>,
  now: number,
  read: (keys: string[]) => Map<string, Promise<T>>,
  what: string,
  atOf?: (value: T) => number,
): Map<string, Promise<T>> {
  const out = new Map<string, Promise<T>>();
  const due: string[] = [];
  const waiting: string[] = [];
  for (const key of new Set(keys)) {
    const e = map.get(key);
    const age = e?.good ? now - e.good.at : Infinity;
    if (e?.good && age < AVERAGES_TTL_MS) {
      out.set(key, Promise.resolve(e.good.value));
      continue;
    }
    const failedLately = !!e?.failed && now - e.failed.at < FAILED_FOR_MS;
    if (!e?.flight && !failedLately) due.push(key);
    if (e?.good && age < AVERAGES_TTL_MS + STALE_MAX_MS) out.set(key, Promise.resolve(e.good.value));
    else if (e && !e.flight && failedLately) out.set(key, Promise.reject(e.failed!.error));
    else waiting.push(key);
  }
  if (due.length > 0) {
    // Behind the caller where it waits on none of it: every key due has a good reading it is answered with.
    const behind = due.every((key) => !waiting.includes(key));
    const reads = behind ? outsideReads(() => outsideRequest(() => outsideCount(() => read(due)))) : read(due);
    for (const key of due) {
      const e: Kept<T> = map.get(key) ?? { good: null, flight: null, failed: null };
      map.set(key, e);
      const flight = reads.get(key)!;
      e.flight = flight;
      flight.then(
        (value) => {
          if (map.get(key) !== e || e.flight !== flight) return;
          e.good = { at: atOf ? atOf(value) : now, value };
          e.failed = null;
          e.flight = null;
        },
        (error) => {
          log.warn("projection", `${what} for ${key} couldn't be read`, error);
          if (map.get(key) !== e || e.flight !== flight) return;
          e.failed = { at: now, error };
          e.flight = null;
        },
      );
    }
  }
  for (const key of waiting) out.set(key, map.get(key)!.flight!);
  return out;
}

/** What the averages are read from, every product asked for at once (AFK-2801). */
export interface ProjectionReads {
  /** Each product's record; one missing reads as empty. */
  projectionRecords(productIds: readonly string[], to: string): Promise<ReadonlyMap<string, ProjectionRecord>>;
  /** Their landers (AFK-2471), `landersOf`'s; none where not given. */
  landers?(productIds: readonly string[], to: string): Promise<ReadonlyMap<string, LanderFigure[]>>;
  /** The last good averages the store keeps of each (AFK-5795), one it holds none of left out; none kept where not given. */
  keptAverages?(productIds: readonly string[]): Promise<ReadonlyMap<string, Averages>>;
  /** Keep a product's averages, just read from its record, in the store. */
  keepAverages?(productId: string, averages: Averages): Promise<void>;
}

const EMPTY_RECORD: ProjectionRecord = { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] };

/**
 * Each product's averages now, read at most hourly: 14-day averages barely
 * move in an hour. The products due a read are read together, in the same
 * statements however many there are (AFK-2801), and kept as `keptReads`
 * keeps a reading (AFK-4084). The Delivery lead (P9) may
 * `invalidateProjection` on the events it wakes on; the schedule itself is
 * computed on each read.
 */
export function projectionAveragesOf(store: ProjectionReads, productIds: readonly string[], now: number = Date.now()): Map<string, Promise<Averages>> {
  return keptReads(cache, productIds, now, (missing) => {
    const to = new Date(now).toISOString();
    // A product this process holds nothing good of is answered from the
    // store's last good reading while that is young enough to answer
    // (AFK-5795): a server just started, or just given the lease, reads one
    // row rather than every Do's 16 days. A reading from before a forgetting
    // is no answer.
    const fromRecords = (ids: string[]): Map<string, Promise<Averages>> => {
      if (ids.length === 0) return new Map();
      const read = Promise.all([store.projectionRecords(ids, to), store.landers?.(ids, to)]);
      return new Map(
        ids.map((id) => [
          id,
          read.then(([records, landers]) => {
            const averages = averagesFrom(records.get(id) ?? EMPTY_RECORD, to, landers?.get(id) ?? []);
            if (store.keepAverages) keepInStore(store.keepAverages, id, averages);
            return averages;
          }),
        ]),
      );
    };
    const cold = missing.filter((id) => !cache.get(id)?.good);
    // A refresh of what this process holds goes straight to the record.
    if (cold.length === 0 || !store.keptAverages) return fromRecords(missing);
    const stored = store.keptAverages(cold).then(
      (found) => new Map([...found].filter(([id, a]) => answers(Date.parse(a.at), now) && Date.parse(a.at) >= forgottenAt(id))),
      (e: unknown) => {
        log.warn("projection", "the averages the store keeps couldn't be read", e);
        return new Map<string, Averages>();
      },
    );
    const read = stored.then((found) => fromRecords(missing.filter((id) => !found.has(id))));
    return new Map(missing.map((id) => [id, stored.then((found) => found.get(id) ?? read.then((r) => r.get(id)!))]));
  }, "the projection's averages", (a) => Date.parse(a.at));
}

/** Whether a reading taken at `at` is still answered at `now`: within its keep, or the hour past it a failing refresh is covered for. */
const answers = (at: number, now: number) => now - at < AVERAGES_TTL_MS + STALE_MAX_MS;

/** Write a product's averages to the store, behind whoever read them: a failed write is logged, and the next good read writes again. */
function keepInStore(keep: NonNullable<ProjectionReads["keepAverages"]>, id: string, averages: Averages): void {
  void outsideRequest(() => outsideCount(() => keep(id, averages))).catch((e: unknown) =>
    log.warn("projection", `the projection's averages for ${id} couldn't be kept in the store`, e),
  );
}

/** When each product's averages were last forgotten (`ALL` for every product's), so a reading the store kept from before isn't answered. */
const forgotten = (kept.__afkProjectionForgotten ??= new Map());
const ALL = "*";
const forgottenAt = (id: string) => Math.max(forgotten.get(id) ?? 0, forgotten.get(ALL) ?? 0);

/** One product's averages now: `projectionAveragesOf` for one. */
export function projectionAverages(store: ProjectionReads, productId: string, now: number = Date.now()): Promise<Averages> {
  return projectionAveragesOf(store, [productId], now).get(productId)!;
}

/** Forget a product's averages, so the next read takes them from the record again. */
export function invalidateProjection(productId?: string, now: number = Date.now()): void {
  if (productId) cache.delete(productId);
  else cache.clear();
  forgotten.set(productId ?? ALL, now);
  reserves.clear();
}

const reserves = (kept.__afkCellUseV2 ??= new Map());

/** What a cell's Dos' live stretches say of it: the reserve, the live Do-hours in the 14 days (AFK-3122), and the slots its waits show (AFK-2627). */
export interface CellUse {
  reserve: ReserveShare[];
  liveHours: number;
  /** `queueSlotsFrom`'s, where the store reads waits and a Do waited; else null. */
  queueSlots: number | null;
}

/**
 * A cell's reserve (AFK-1474) and live Do-hours (AFK-3122) now, from every
 * product it serves, read at most hourly per cell and set of products and
 * kept as the averages are (`keptReads`, AFK-4084).
 */
export function cellUse(
  store: {
    liveStretches(productIds: readonly string[], to: string): Promise<LiveStretch[]>;
    doWaitStretches?(productIds: readonly string[], to: string): Promise<{ from: string; to: string }[]>;
  },
  cellId: string,
  productIds: readonly string[],
  now: number = Date.now(),
): Promise<CellUse> {
  const key = `${cellId} ${[...productIds].sort().join(",")}`;
  return keptReads(reserves, [key], now, () => {
    const to = new Date(now).toISOString();
    const waitsOf = async () => (store.doWaitStretches ? await store.doWaitStretches(productIds, to) : null);
    const use = Promise.all([store.liveStretches(productIds, to), waitsOf()]).then(([x, waits]) => ({
      reserve: reserveFrom(x, to),
      liveHours: liveHoursFrom(x, to),
      queueSlots: waits ? queueSlotsFrom(x, waits, to) : null,
    }));
    return new Map([[key, use]]);
  }, `the use of cell ${cellId}`).get(key)!;
}

/** A cell's reserve now (AFK-1474): `cellUse`'s. */
export function cellReserve(
  store: { liveStretches(productIds: readonly string[], to: string): Promise<LiveStretch[]> },
  cellId: string,
  productIds: readonly string[],
  now: number = Date.now(),
): Promise<ReserveShare[]> {
  return cellUse(store, cellId, productIds, now).then((u) => u.reserve);
}
