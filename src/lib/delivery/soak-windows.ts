import type { RouteReading } from "../domain/delivery-chains";
import type { MaintenanceWindow } from "../ops-schedule-types";

/**
 * A place's declared maintenance windows over a soak (AFK-12236, part 2 of
 * the plan for AFK-12234): a `soak:` line's `maintenance Sun 12:00 4h`, in
 * UTC, weekly. The soak's readings are kept by the hour, so a reading kept in
 * an hour a window overlaps counts for nothing ({@link outsideWindows}), and
 * the soak's targets line says how many whole hours of readings that set
 * aside ({@link readingsAside}). The floor counts only time outside the
 * windows, so it sets aside the windows' own time ({@link floorAside}). A
 * crash or stall a load run read over a stretch a window overlaps counts for
 * nothing either ({@link windowOver}, AFK-13289).
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** One stretch a window set aside: when, in epoch ms, and the window's clause. */
export interface AsideSpell {
  start: number;
  end: number;
  window: string;
}

/** What the windows set aside over a span: how long, their union, and each stretch. */
export interface SetAside {
  ms: number;
  spells: AsideSpell[];
}

const NONE: SetAside = { ms: 0, spells: [] };

/** Each time a window falls that overlaps [from, to), unclipped, in time order. */
function occurrences(windows: readonly MaintenanceWindow[], from: number, to: number): AsideSpell[] {
  const out: AsideSpell[] = [];
  for (const w of windows) {
    const lo = new Date(from - w.hours * HOUR_MS);
    const sunday = Date.UTC(lo.getUTCFullYear(), lo.getUTCMonth(), lo.getUTCDate() - lo.getUTCDay());
    for (let s = sunday + w.day * DAY_MS + w.minute * 60_000; s < to; s += WEEK_MS) {
      if (s + w.hours * HOUR_MS > from) out.push({ start: s, end: s + w.hours * HOUR_MS, window: w.text });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** How long the stretches cover together, where two windows overlap each other counted once. */
function unionMs(spells: readonly AsideSpell[]): number {
  let ms = 0;
  let reach = -Infinity;
  for (const s of spells) {
    const start = Math.max(s.start, reach);
    if (s.end > start) ms += s.end - start;
    reach = Math.max(reach, s.end);
  }
  return ms;
}

/** Each stretch cut to [from, to), dropping one left empty. */
function clipped(spells: readonly AsideSpell[], from: number, to: number): AsideSpell[] {
  return spells.map((s) => ({ ...s, start: Math.max(s.start, from), end: Math.min(s.end, to) })).filter((s) => s.end > s.start);
}

/** The windows' own time inside [from, to), which the floor doesn't count. */
export function floorAside(windows: readonly MaintenanceWindow[] | undefined, from: Date, to: Date): SetAside {
  if (!windows?.length || to <= from) return NONE;
  const spells = clipped(occurrences(windows, from.getTime(), to.getTime()), from.getTime(), to.getTime());
  return { ms: unionMs(spells), spells };
}

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
const nextHour = (ms: number) => Math.ceil(ms / HOUR_MS) * HOUR_MS;

/** The whole hours of readings the windows set aside from `from`'s hour to `to`: each window widened to the hours it overlaps. */
export function readingsAside(windows: readonly MaintenanceWindow[] | undefined, from: Date, to: Date): SetAside {
  if (!windows?.length || to <= from) return NONE;
  const lo = hourOf(from.getTime());
  const hi = nextHour(to.getTime());
  const widened = occurrences(windows, lo, hi).map((s) => ({ ...s, start: hourOf(s.start), end: nextHour(s.end) }));
  const spells = clipped(widened, lo, hi);
  return { ms: unionMs(spells), spells };
}

/** The readings kept in an hour no window overlaps: those in one count for nothing. */
export function outsideWindows(kept: RouteReading[], windows: readonly MaintenanceWindow[] | undefined): RouteReading[] {
  if (!windows?.length) return kept;
  return kept.filter((r) => occurrences(windows, Date.parse(r.hour), Date.parse(r.hour) + HOUR_MS).length === 0);
}

/** The newest time a window falls that overlaps [from, to), the one nearest the stretch's end, or null: a crash or stall read over that stretch counts for nothing (AFK-13289). */
export function windowOver(windows: readonly MaintenanceWindow[] | undefined, from: Date, to: Date): AsideSpell | null {
  if (!windows?.length || to <= from) return null;
  return occurrences(windows, from.getTime(), to.getTime()).at(-1) ?? null;
}
