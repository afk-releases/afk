import { holdingResets } from "./reset-asks";
import type { Account } from "./domain/clients";
import { takeReset } from "./store/bound/accounts";
import { refreshWeekReadings } from "./store/bound/limit-readings";
import { log } from "./log";

/**
 * A Claude reset read used (AFK-10638, Decided 8): the reading refresh's
 * own weekly reading of a subscription falling back by more than
 * `WOBBLE_POINTS` from its previous one, with its reset time unchanged.
 * A full reset empties the week, and the week still resets on its own day.
 *
 * Only the refresh's own turns count (`by_refresh`, `recordLimitReadings`),
 * never a session's reading: on 17 and 31 Oct single readings stored
 * against the wrong account dipped and bounced back (AFK-6299). Both
 * readings must be taken after the resets were recorded, so a reset used
 * before an Admin recorded what was left is never taken again. Each fall is
 * taken once (`takeReset`), and the sweep runs this once a tick.
 */

/**
 * The provider's own wobble, in points: a week's reading falls back by one
 * point now and then with no reset. Of the 199 falls with an unchanged reset
 * time stored between 27 Oct and 26 Nov 2026, 196 were of one point and the
 * other three of 20, 99 and 100.
 */
export const WOBBLE_POINTS = 1;

/** One weekly reading the refresh stored, raw (0–1). */
export interface RefreshWeek {
  at: string;
  resetsAt: string;
  utilization: number;
}

/**
 * When a reset was read used, from a subscription's newest two refresh
 * readings, newest first, or null: the newer below the older by more than
 * the wobble under the same reset, both taken since `recordedAt`.
 */
export function resetSeenAt(newestTwo: readonly RefreshWeek[], recordedAt: string | null): string | null {
  const [newer, older] = newestTwo;
  if (!newer || !older) return null;
  const since = recordedAt ? Date.parse(recordedAt) : Number.NEGATIVE_INFINITY;
  if (!(Date.parse(older.at) >= since)) return null;
  if (Date.parse(newer.resetsAt) !== Date.parse(older.resetsAt)) return null;
  // Rounded to the whole points the provider reports, so 0.98 less 0.97 reads as the 1 it is.
  return Math.round((older.utilization - newer.utilization) * 100) > WOBBLE_POINTS ? newer.at : null;
}

/**
 * The sweep's pass, over the accounts its tick read: take one reset from
 * each subscription whose refresh read one used. The accounts it took one
 * from. Where none holds any, it reads nothing.
 */
export async function takeUsedResets(accounts: Iterable<Account>): Promise<string[]> {
  const holding = holdingResets(accounts);
  if (holding.length === 0) return [];
  const reads = await refreshWeekReadings(holding.map((a) => a.id));
  const took: string[] = [];
  for (const a of holding) {
    const at = resetSeenAt(reads.get(a.id) ?? [], a.resets!.recordedAt);
    if (!at || (a.resets!.usedAt && Date.parse(a.resets!.usedAt) >= Date.parse(at))) continue;
    if (await takeReset(a.id, at)) {
      took.push(a.id);
      log.info("reset-seen", `${a.name}'s week fell back at ${at} with its reset unchanged: one Claude reset read used`);
    }
  }
  return took;
}
