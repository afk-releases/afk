import type { VerifyCriterion } from "./domain/chrome-status";

/* ---------------------------------------------------------------------------
 * A Do's criteria map (AFK-10641): until AFK-15346 took it off the Verify
 * ask, a Do gave one entry for each numbered line of the todo's acceptance
 * criteria, with what shows it and what those cases did on the merge base's
 * code. A reading of 60 Dos found it seldom caught a gap that breaking each
 * added branch would have missed. Rounds asked with one still hold it, and
 * the change record still shows it.
 * ------------------------------------------------------------------------- */

/** The map as the change record shows it: one line an entry, in the criteria's order. */
export function criteriaMapLines(map: readonly VerifyCriterion[]): string[] {
  return [...map].sort((a, b) => a.n - b.n).map((e) => `${e.n}. shown by: ${e.shownBy} — at the base: ${e.atBase}`);
}
