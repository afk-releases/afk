import { type Product } from "./domain/products";
import { CADENCE_LABELS, EXPLORATIONS_KIND, PASS_ROLE, type CadenceLabel } from "./domain/sessions";
import { type ListedTodo, type TodoSize } from "./domain/todos";
import { rowOf, UPKEEP, type RowWorld } from "./order";
import type { ClassAverage, ScheduleAverages } from "./projection-types";
import type { CadenceRun, DoStart, PaceSpend, PaceTotal } from "./store/measures";
import { dollars } from "./pace-words";

/**
 * The pace (AFK-1187, P7 of epic AFK-1179's plan): each product's dollars a
 * day. Pure and store-free; `pace-read.ts` reads the store for it.
 *
 * Settled with AFK-1123 on 18 Oct 2026:
 * - A product with no chosen pace isn't held by one. Its projection reads
 *   last week's rate, but the sweep does not: a default taken from what the
 *   pace itself limits could only ratchet down.
 * - A chosen pace holds the sweep one way (AFK-3595, on Laurence's call of
 *   29 Oct 2026, in place of AFK-1946's two): once the last seven days'
 *   paced spend, everything the product spent outside incidents, reaches
 *   seven times the pace, nothing new starts until enough of it rolls off.
 *   The window rolls, so no midnight opens a fresh week, and a busy day
 *   borrows from the quiet ones around it. Reviving a resting Do is work
 *   under way, and the pace never holds it.
 * - Spend on no todo is overhead (AFK-1946): explorations, roles, passes,
 *   the demo, chats. It spends from the pace, and is never held by it.
 * - Upkeep's share is a share of the starts, not of the dollars (AFK-1325,
 *   settled with AFK-1322): each lane's Dos started today (`interleave`).
 * - An incident is past the pace while incidents' spend this London week is
 *   under 15% of seven days at the pace (decision 42); past that it still
 *   goes first, but under the pace like the rest.
 */

/** Of a week at the pace, what an incident may spend past it (decision 42). */
export const INCIDENT_RESERVE = 0.15;

/** Which part of a product's pace a todo spends from. */
export type Lane = "roadmap" | "upkeep" | "incident";

/** Which part of a product's pace its spend comes from: a todo's lane, or overhead, the spend on no todo (AFK-1946). */
export type SpendLane = Lane | "overhead";

/** What a todo's lane is read from: a milestone's mark where the read carries it. */
type LaneTodo = Pick<ListedTodo, "id" | "epicId" | "incidentAt"> & Partial<Pick<ListedTodo, "milestoneAt">>;

/** A todo's lane where its start recorded none: an incident's own, upkeep's, or the roadmap's for a todo in an item of its own. */
export function laneOf(todo: LaneTodo, world: Pick<RowWorld, "placements">): Lane {
  if (todo.incidentAt) return "incident";
  return rowOf({ ...todo, milestoneAt: todo.milestoneAt ?? null }, world) === UPKEEP ? "upkeep" : "roadmap";
}

/**
 * One product's spend by lane over the rolling last seven days
 * (`sevenDays`, what the pace holds against, AFK-3595), the last 24 hours
 * (`today`, what spreads starts fairly between products) and this London
 * week (the incident reserve's), the last 24 hours' by todo, and the paced
 * lanes' seven days by the hour (AFK-1946). Overhead's London week isn't
 * kept: nothing reads it.
 */
export interface LaneSpend {
  sevenDays: Record<SpendLane, number>;
  today: Record<SpendLane, number>;
  week: Record<Lane, number>;
  byTodoToday: Map<string, number>;
  /** The paced lanes' spend (roadmap, upkeep and overhead) over the seven days by the hour it fell in, keyed by the hour's start: what the projection's window is seeded with. */
  pacedHours: Record<string, number>;
}

export function emptyLaneSpend(): LaneSpend {
  return {
    sevenDays: { roadmap: 0, upkeep: 0, incident: 0, overhead: 0 },
    today: { roadmap: 0, upkeep: 0, incident: 0, overhead: 0 },
    week: { roadmap: 0, upkeep: 0, incident: 0 },
    byTodoToday: new Map(),
    pacedHours: {},
  };
}

/**
 * The store's spend rows, summed by product and lane. Closed todos count:
 * what they spent in the window is spent. With `totals`, what each product
 * spent outside its todos is its overhead: its whole spend by the hour,
 * less its todos' in the same hour, never below nothing (AFK-1946), over
 * the last 24 hours and over the seven days alike.
 */
export function laneSpendOf(
  rows: readonly PaceSpend[],
  worldOf: (productId: string) => RowWorld,
  totals: readonly Pick<PaceTotal, "productId" | "hours" | "weekHours">[] = [],
): Map<string, LaneSpend> {
  const out = new Map<string, LaneSpend>();
  const of = (productId: string) => {
    let s = out.get(productId);
    if (!s) out.set(productId, (s = emptyLaneSpend()));
    return s;
  };
  const onTodos = new Map<string, { day: Record<string, number>; week: Record<string, number> }>();
  const add = (into: Record<string, number>, h: string, usd: number) => (into[h] = (into[h] ?? 0) + usd);
  for (const r of rows) {
    const s = of(r.productId);
    // The lane its Do started in, where it recorded one (AFK-2245).
    const lane = r.lane ?? laneOf({ ...r, id: r.todoId }, worldOf(r.productId));
    s.sevenDays[lane] += r.sevenDaysUsd ?? 0;
    s.today[lane] += r.todayUsd;
    s.week[lane] += r.weekUsd;
    if (r.todayUsd > 0) s.byTodoToday.set(r.todoId, (s.byTodoToday.get(r.todoId) ?? 0) + r.todayUsd);
    const mine = onTodos.get(r.productId) ?? { day: {}, week: {} };
    onTodos.set(r.productId, mine);
    for (const [h, usd] of Object.entries(r.hours ?? {})) add(mine.day, h, usd);
    for (const [h, usd] of Object.entries(r.weekHours ?? {})) {
      add(mine.week, h, usd);
      if (lane !== "incident") add(s.pacedHours, h, usd);
    }
  }
  for (const t of totals) {
    const s = of(t.productId);
    const mine = onTodos.get(t.productId) ?? { day: {}, week: {} };
    for (const [h, usd] of Object.entries(t.hours)) s.today.overhead += Math.max(usd - (mine.day[h] ?? 0), 0);
    for (const [h, usd] of Object.entries(t.weekHours ?? {})) {
      const overhead = Math.max(usd - (mine.week[h] ?? 0), 0);
      if (overhead <= 0) continue;
      s.sevenDays.overhead += overhead;
      add(s.pacedHours, h, overhead);
    }
  }
  return out;
}

/** One product's Dos started today, oldest first, each by its lane: incidents' are not counted (AFK-1325). */
export type LaneStarts = Exclude<Lane, "incident">[];

/**
 * The store's starts, by product, in the order they were made, each in the
 * lane it recorded (AFK-2245): a pulled upkeep todo's start is the
 * Roadmap's, and stays so once its blocker closes. A start that recorded
 * none, made before, reads its todo's lane as it stands now.
 */
export function laneStartsOf(rows: readonly DoStart[], worldOf: (productId: string) => RowWorld): Map<string, LaneStarts> {
  const out = new Map<string, LaneStarts>();
  for (const r of rows) {
    const lane = r.lane ?? laneOf({ ...r, id: r.todoId }, worldOf(r.productId));
    if (lane === "incident") continue;
    out.set(r.productId, [...(out.get(r.productId) ?? []), lane]);
  }
  return out;
}

/** What spent from the pace over the last seven days: everything but incidents, which spend past it, overhead included (AFK-1946, AFK-3595). */
export function pacedSevenDays(s: LaneSpend): number {
  return s.sevenDays.roadmap + s.sevenDays.upkeep + s.sevenDays.overhead;
}

/** What a todo's class is read from: whether it is in an epic, and its size where afk has read one. */
type ClassTodo = Pick<ListedTodo, "epicId"> & Partial<Pick<ListedTodo, "size">>;

const classes = new WeakMap<object, Map<string, ClassAverage>>();

/**
 * A todo's class average, as the projection takes it (AFK-3407): its size's
 * figures, or the whole record's for a todo afk hasn't sized, with the
 * filer's answer cost of its side of the epic split, which is much higher
 * where an exploration answers. Averages with no sizes, as a fixture's,
 * give the epic split whole. Kept per averages, since the schedule asks for
 * a todo's class at every step.
 */
export function classOf(
  todo: { inEpic: boolean; size?: TodoSize | null },
  averages: Pick<ScheduleAverages, "inEpic" | "outside" | "bySize" | "whole">,
): ClassAverage {
  const split = todo.inEpic ? averages.inEpic : averages.outside;
  const sized = (todo.size ? averages.bySize?.[todo.size] : undefined) ?? averages.whole;
  if (!sized) return split;
  let kept = classes.get(averages);
  if (!kept) classes.set(averages, (kept = new Map()));
  const key = `${todo.size ?? ""} ${todo.inEpic}`;
  let k = kept.get(key);
  if (!k) kept.set(key, (k = { ...sized, filerUsd: split.filerUsd, usd: sized.doUsd + split.filerUsd }));
  return k;
}

const listedClass = (todo: ClassTodo, averages: ScheduleAverages) => classOf({ inEpic: todo.epicId !== null, size: todo.size }, averages);

/** What a todo is expected to cost. */
export function expectedUsd(todo: ClassTodo, averages: ScheduleAverages): number {
  return listedClass(todo, averages).usd;
}

/**
 * What a running todo burns, dollars an hour, while it runs (AFK-1946): its
 * class's cost over its mean running hours, as the projection accrues it
 * into the pace's window.
 * Its cost over its elapsed hours, rests included, read a live Do at about
 * a third of what it burns; over the median running hours, at half again.
 */
export function burnPerHour(todo: ClassTodo, averages: ScheduleAverages): number {
  return burnOf(listedClass(todo, averages));
}

/** What a todo of this class burns, dollars an hour, while it runs: see `burnPerHour`. */
export function burnOf(k: ClassAverage): number {
  const running = k.burnHours ?? k.runHours;
  if (running > 0) return k.usd / running;
  return k.hours > 0 ? k.usd / k.hours : 0;
}

/** What the sweep weighs for one start on a product. */
export interface PaceGateInput {
  /** The chosen pace, or null where none holds it. */
  perDay: number | null;
  /** Spent from the pace over the last seven days: roadmap, upkeep and overhead (AFK-3595). */
  sevenDaysUsd: number;
  /** Incidents' spend this London week. */
  incidentWeekUsd: number;
  /** Whether the todo it would start is an incident. */
  incident: boolean;
}

/**
 * Why a start waits on the pace, or null where the pace has room for it:
 * "the last 7 days spent $17,500, a week at $2,500 a day" (AFK-3595).
 */
export function paceHold(g: PaceGateInput): string | null {
  if (g.perDay === null) return null;
  if (g.incident && g.incidentWeekUsd < INCIDENT_RESERVE * 7 * g.perDay) return null;
  // The week's figure, not what was spent past it: the clause says what was reached.
  if (g.sevenDaysUsd >= 7 * g.perDay) return `the last 7 days spent ${dollars(7 * g.perDay)}, a week at ${dollars(g.perDay)} a day`;
  return null;
}

/** What a product's schedule is read from, for its overhead's price. */
export type CadenceProduct = Pick<
  Product,
  "rolesOn" | "archPassIntervalDays" | "archPassIntervalCommits" | "uxPassIntervalDays" | "securityPassIntervalDays" | "operationsPassIntervalDays"
>;

/**
 * Each scheduled kind's interval in days, where its cadence prices it
 * (AFK-1946): a pass whose role is on, due every so many days and on
 * nothing else (the demo, while its cadence ran, until AFK-1955). A pass with a commit count beside its days is
 * due at whichever comes first, so its days overstate the gap: it is priced
 * with the rest, as is one with no schedule.
 */
export function cadenceIntervals(p: CadenceProduct): Partial<Record<CadenceLabel, number>> {
  const out: Partial<Record<CadenceLabel, number>> = {};
  const on = (role: (typeof PASS_ROLE)[keyof typeof PASS_ROLE]) => p.rolesOn.includes(role);
  const days = (n: number | null) => (n !== null && n > 0 ? n : null);
  const arch = p.archPassIntervalCommits === null ? days(p.archPassIntervalDays) : null;
  if (arch && on(PASS_ROLE.architecture)) out["Codebase pass"] = arch;
  const ux = days(p.uxPassIntervalDays);
  if (ux && on(PASS_ROLE.ux)) out["UX pass"] = ux;
  const security = days(p.securityPassIntervalDays);
  if (security && on(PASS_ROLE.security)) out["Security pass"] = security;
  // Due only while the Ops policy names a serving place (AFK-2878), which this doesn't read: a product that never served has no runs, so it prices nothing, and one that stopped is priced at its usual run until it is switched off or its interval cleared.
  const operations = days(p.operationsPassIntervalDays);
  if (operations && on(PASS_ROLE.operations)) out["Operations pass"] = operations;
  return out;
}

const medianOf = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The kinds a product's overhead is shown by (AFK-1947): each scheduled kind, the explorations, and the rest. */
export type OverheadKind = CadenceLabel | typeof EXPLORATIONS_KIND | "rest";

/**
 * A product's overhead, dollars a day (AFK-1946): the spend on no todo
 * that the pace pays whatever starts. A scheduled kind its cadence prices
 * costs its usual run, the median of its last four, each part's together
 * where a run has several, over its interval, so
 * a cadence change shows at once. Everything else on no todo is its mean a
 * day over the last seven. `overheadWeekUsd` is the seven days' spend on no
 * todo, and `cadenceWeekUsd` what each scheduled kind, and the
 * explorations, spent of it. A scheduled kind its cadence doesn't price,
 * and the explorations, are shown apart at their mean (AFK-1947), which
 * moves nothing between the kinds and the total.
 */
export function overheadRate(input: {
  intervals: Partial<Record<CadenceLabel, number>>;
  runs: readonly Pick<CadenceRun, "label" | "part" | "usd">[];
  overheadWeekUsd: number;
  cadenceWeekUsd: Partial<Record<string, number>>;
}): { perDay: number; byKind: Partial<Record<OverheadKind, number>> } {
  const byKind: Partial<Record<OverheadKind, number>> = {};
  let rest = input.overheadWeekUsd;
  for (const label of [...CADENCE_LABELS, EXPLORATIONS_KIND] as const) {
    const week = input.cadenceWeekUsd[label] ?? 0;
    const days = label === EXPLORATIONS_KIND ? undefined : input.intervals[label];
    if (days !== undefined) {
      // A run's usual cost is each part's median of its last four, together: a demo is its preparation and the demo (AFK-1947).
      const parts = new Map<string, number[]>();
      for (const r of input.runs) if (r.label === label) parts.set(r.part ?? label, [...(parts.get(r.part ?? label) ?? []), r.usd]);
      byKind[label] = [...parts.values()].reduce((n, usd) => n + medianOf(usd.slice(0, 4)), 0) / days;
    } else if (week > 0) byKind[label] = Math.min(week, Math.max(rest, 0)) / 7;
    rest -= week;
  }
  byKind.rest = Math.max(rest, 0) / 7;
  const perDay = Object.values(byKind).reduce((a, b) => a + (b ?? 0), 0);
  return { perDay, byKind };
}
