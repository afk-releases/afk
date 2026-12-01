import { READING_NAMES } from "./record";

/** A reading summed by its name, nought where no landing recorded it. */
const summedOf = (summed: Readonly<Record<string, number>>, name: string): number => summed[name] ?? 0;

/**
 * The share Q15 targets (AFK-11276; the Verification standard's Code
 * health *Measures*): of the new or changed functions landed, those with no
 * smell, from landings' `code-health` readings summed by name. A smell a
 * commit body explains is still a miss, so explained functions take
 * nothing off. Null where no new or changed function landed, which is no
 * share at all rather than a clean one.
 */
export function cleanShare(summed: Readonly<Record<string, number>>): number | null {
  const landed = summedOf(summed, READING_NAMES.newOrChanged);
  if (landed <= 0) return null;
  return (landed - summedOf(summed, READING_NAMES.smelly)) / landed;
}
