import { type Product } from "./domain/products";
import { type WaitEvent, type WaitReading } from "./domain/todos";
import type { EventTiming, TodoForecast } from "./projection";
import type { RecordedEvent } from "./projection-types";

/**
 * What the schedule takes of afk's reading of a todo's waits (AFK-3166, D2
 * of AFK-3141's plan), and when each event it can name next happens. Pure:
 * `order-horizon.ts` hands it the reading, the product and its record.
 */

/**
 * Whether the schedule reads the readings at all. AFK-3141's bar (AFK-3166):
 * on only where a replay of AFK-2473's snapshots puts row ends and closes
 * nearer what happened than the class rest alone. AFK-3166's closing body
 * has the replay, and AFK-11672's the score that kept proves after alone.
 */
export const FORECAST_READ = true;

/**
 * The schedule's forecast from a reading: its proves-after refs alone, and
 * none where it has none. Scored on landed closes, an anchor put a todo's
 * wake further from its close than its class's rest on install and
 * delivery anchors alike, and a window or an event further still, so none
 * is taken, stored readings included (AFK-11672).
 */
export function forecastOf(reading: WaitReading | null): TodoForecast | null {
  if (!reading || reading.provesAfter.length === 0) return null;
  return { anchor: null, windowHours: null, event: null, provesAfter: reading.provesAfter };
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The passes' stored schedules, by the event that names each. */
const PASSES = {
  "architecture-pass": ["lastArchPassAt", "archPassIntervalDays"],
  "ux-pass": ["lastUxPassAt", "uxPassIntervalDays"],
  "security-pass": ["lastSecurityPassAt", "securityPassIntervalDays"],
} as const satisfies Partial<Record<WaitEvent, readonly [keyof Product, keyof Product]>>;

type ScheduledFields = "rolesOn" | (typeof PASSES)[keyof typeof PASSES][number];

/**
 * When each event a forecast can name next happens, for one product
 * (AFK-3166). An event the product schedules takes that schedule: each
 * pass at its interval after the last. A deck has no schedule since
 * AFK-1955 retired the demo cadence, so nothing forecasts one. Any other takes the record's last
 * occurrence and median gap. An event with neither is left out, and a
 * forecast naming it keeps its class's rest.
 */
export function eventTimings(
  product: Pick<Product, ScheduledFields>,
  recorded: Readonly<Record<string, RecordedEvent>> | undefined,
  now: number,
): Record<string, EventTiming> {
  const out: Record<string, EventTiming> = {};
  for (const [event, r] of Object.entries(recorded ?? {})) {
    if (r.gapHours !== null && r.gapHours > 0) out[event] = { at: r.lastAt, everyHours: r.gapHours, slipHours: 0 };
  }
  delete out.deck;
  for (const [event, [last, every]] of Object.entries(PASSES)) {
    const at = product[last] as string | null;
    const days = product[every] as number | null;
    if (at && days && days > 0) out[event] = { at: new Date(Date.parse(at) + days * DAY).toISOString(), everyHours: days * 24, slipHours: 0 };
  }
  return out;
}
