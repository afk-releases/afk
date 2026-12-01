import type { SpendProductRow } from "./domain/chrome-status";
import type { SpendKind } from "./domain/spend";

/**
 * How the Spend screen writes a figure and lays out a bar (AFK-317). Pure,
 * so the rules that are easy to get quietly wrong — a bar that overflows its
 * track, a tail row that drops a product's mix — are tested apart from the
 * page.
 */

/** What colour means on this screen, and only this: a class for each kind. */
export const KIND_LABEL: Record<SpendKind, string> = {
  todos: "Todos",
  explorations: "Explorations",
  other: "Other",
};

export const KINDS: readonly SpendKind[] = ["todos", "explorations", "other"];

/**
 * Dollars at API list price. `whole` is for a headline (the canvas's "$3,038");
 * a row that ranks things keeps its cents ("$101.43"), since two rows a few
 * dollars apart are the reason it is there. Under $10 a headline keeps its
 * cents too: with no percentage beside it (AFK-914), "$0" for 37 cents
 * would say nothing was spent.
 */
export function formatSpendUsd(usd: number, style: "whole" | "cents" = "cents"): string {
  const whole = style === "whole" && (usd === 0 || Math.abs(usd) >= 10);
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  });
}

/** `2026-09-14` → the local date it names, without going through UTC. */
export function parseDayKey(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/**
 * The widths of a stacked bar's segments, as percentages of its track.
 *
 * A bar measured against `scale` (a limit's 100, or the largest product) that
 * would run past its track is squeezed to fit rather than allowed to overflow,
 * which only happens when a window's readings and its ledger disagree — and
 * then the honest picture is a full bar, not one that spills out of its card.
 */
export function segmentWidths(
  parts: Record<SpendKind, number>,
  scale: number,
): Record<SpendKind, number> {
  const total = KINDS.reduce((sum, k) => sum + parts[k], 0);
  const squeeze = total > scale && total > 0 ? scale / total : 1;
  const width = (k: SpendKind) => (scale > 0 ? (parts[k] / scale) * 100 * squeeze : 0);
  return Object.fromEntries(KINDS.map((k) => [k, width(k)])) as Record<SpendKind, number>;
}

/**
 * The first `keep` products, then everything else as one row — the canvas's
 * "3 others". The tail carries the sum of what it folds, kind by kind, so its
 * bar still says what mix the small ones were.
 */
export function collapseProducts(
  rows: SpendProductRow[],
  keep: number,
): { shown: SpendProductRow[]; others: SpendProductRow | null } {
  if (rows.length <= keep + 1) return { shown: rows, others: null };
  const rest = rows.slice(keep);
  const others: SpendProductRow = {
    productId: null,
    name: `${rest.length} others`,
    sessions: 0,
    usd: 0,
    kinds: Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<SpendKind, number>,
  };
  for (const r of rest) {
    others.sessions += r.sessions;
    others.usd += r.usd;
    for (const k of KINDS) others.kinds[k] += r.kinds[k];
  }
  return { shown: rows.slice(0, keep), others };
}

/** The hatched fill that means "other" — a bar segment or a legend swatch. */
export const OTHER_HATCH =
  "repeating-linear-gradient(135deg, color-mix(in srgb, var(--muted-foreground) 45%, var(--border)) 0 4px, var(--border) 4px 8px)";
