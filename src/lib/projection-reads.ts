import { landerRows } from "./store/bound/line-speed";
import { projectionRecords } from "./store/bound/measures";
import { keepReading, keptReadings } from "./store/bound/settings";
import { landersOf } from "./line-speed";
import { AVERAGES_KEPT_VERSION, type ProjectionReads } from "./projection";
import type { Averages } from "./projection-types";

/** The settings keys a product's last good averages are kept under (AFK-5795), its id after this: another version's rows are never read. */
export const KEPT = `projection_averages:v${AVERAGES_KEPT_VERSION}:`;

/** The kept rows that read as averages: one that doesn't parse, or has no `at`, is left out, and its product's record is read instead. */
export function keptAveragesOf(rows: ReadonlyMap<string, string>): Map<string, Averages> {
  const found = new Map<string, Averages>();
  for (const [id, value] of rows) {
    try {
      const a = JSON.parse(value) as Partial<Averages> | null;
      if (a && typeof a === "object" && typeof a.at === "string") found.set(id, a as Averages);
    } catch {
      // Not averages: the record answers.
    }
  }
  return found;
}

/**
 * What `projectionAveragesOf` reads products' averages from: their records,
 * and their landers as `line-speed.ts` works them out (AFK-2471), each in
 * one read for every product asked for (AFK-2801). Each product's last good
 * averages are kept in the store's settings too (AFK-5795), one row a
 * product, so a server with nothing kept answers from them rather than
 * reading every Do's 16 days.
 */
export const projectionReads: ProjectionReads = {
  projectionRecords,
  landers: (productIds, to) => landersOf({ landerRows }, productIds, to),
  async keptAverages(productIds) {
    return keptAveragesOf(await keptReadings(KEPT, productIds));
  },
  keepAverages: (productId, averages) => keepReading(KEPT, productId, JSON.stringify(averages)),
};
