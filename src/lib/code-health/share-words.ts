/**
 * How a share of new or changed functions landed without a smell reads
 * (AFK-11279, the code-health plan's C4): the one function that words
 * every share Metrics' Code health section shows, so a tile, a week's row
 * and a product's row never read one share two ways.
 */

/** What a share is worded beside: its target, where the product has one, and how many functions missed. */
export interface ShareContext {
  target: number | null;
  missed: number;
}

/** `x` in thousandths, rounded half up, read through six places so a share such as 97.95% isn't taken for 97.9499…%. */
const thousandths = (x: number) => Math.round(Number((x * 1000).toFixed(6)));

/** The share moved a tenth back to its own side of the target, where it would round onto it from either side; a share of exactly the target stays on it. */
function offTarget(tenths: number, share: number, target: number | null): number {
  if (target === null) return tenths;
  const mark = thousandths(target);
  if (tenths !== mark) return tenths;
  const exact = Math.abs(share * 1000 - mark) < 1e-6;
  if (exact) return tenths;
  return share < target ? mark - 1 : mark + 1;
}

/**
 * The share as Metrics shows it, in tenths of a point: rounded to a tenth,
 * never onto its target from either side, 1,000 only where no function
 * missed and at most 999 otherwise.
 */
export function shareTenths(share: number, at: ShareContext): number {
  if (at.missed === 0) return 1000;
  return Math.min(999, offTarget(thousandths(share), share, at.target));
}

/** The share in words: `97.9%` to a tenth, `100%` only where no function missed. */
export function shareWords(share: number, at: ShareContext): string {
  const tenths = shareTenths(share, at);
  return tenths === 1000 ? "100%" : `${(tenths / 10).toFixed(1)}%`;
}

/** A move between two worded shares, in points as they read: `0.1 points`, `1 point`. */
export function pointsWords(tenths: number): string {
  const points = Math.abs(tenths) / 10;
  return `${Number.isInteger(points) ? points : points.toFixed(1)} ${points === 1 ? "point" : "points"}`;
}
