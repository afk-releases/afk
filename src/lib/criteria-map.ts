import type { VerifyCriterion } from "./domain/chrome-status";

/* ---------------------------------------------------------------------------
 * A Do's criteria map (AFK-10641): beside its proof, the Do's Verify ask
 * gives one entry for each numbered line of the todo's acceptance criteria
 * (its own, or its epic's where it has none): the cases that show it, and
 * what they did when the Do ran them on the merge base's code. A test that
 * passes there shows nothing the change did, so the Do finds that gap on its
 * own model before an Opus round has to. The round keeps the map, and the
 * change record shows it; the Verify's brief doesn't, since on the verify
 * eval cases the Do's claims pulled verdicts the wrong way on both sides.
 *
 * The ask is refused before its round where a number has no entry, an entry
 * names a number the criteria lack, or a number has two; criteria with no
 * numbered line need no map.
 * ------------------------------------------------------------------------- */

/** A numbered criterion: a line opening with a whole number and a dot or a bracket, then a space (`1. `, `2) `). `1.2's floor` is not one. */
const NUMBERED = /^\s*(\d+)[.)]\s/;

/** The numbers of the criteria's numbered lines, in order, each once. */
export function criteriaNumbers(text: string | null): number[] {
  const seen = new Set<number>();
  for (const line of (text ?? "").split("\n")) {
    const m = NUMBERED.exec(line);
    if (m) seen.add(Number(m[1]));
  }
  return [...seen];
}

/**
 * A map's entries, at most. afk's todos carry 3 to 12 numbered criteria, so
 * 50 holds any todo a person would write. It bounds the entries the round's
 * row and the change record list, ahead of the refusal reading them; the
 * map's characters are CRITERIA_MAP_MAX's.
 */
export const CRITERIA_MAX = 50;

/** One entry's `shownBy` or `atBase`, at most: the scale of a dispute's `why`, room for a few cases and the assertion each failed at. */
export const CRITERION_FIELD_MAX = 2_000;

/**
 * The whole map, at most, as JSON: the proof's own 20,000 (`PROOF_MAX`), so
 * the map adds no more to a round than the proof beside it can.
 * Twelve criteria at both fields' cap would otherwise put 48,000 in the
 * round's row and the change record.
 */
export const CRITERIA_MAP_MAX = 20_000;

const listed = (ns: readonly number[]) => ns.join(", ");

/** What an entry holds, as the refusals say it. */
const ENTRY_WORDS =
  "`n`, the criterion's number; `shownBy`, the test cases that show it by file and case name, or where no test can, the proof that does; and `atBase`, what those cases did when you ran them on the merge base's code with your test files kept and your other files put back: which failed and at which assertion, or why one passing there is right, or why none ran";

/**
 * Why the ask's criteria map doesn't fit the todo's criteria, every gap at
 * once, or null where it fits. `criteria` is the text the todo is held to.
 */
export function criteriaMapRefusal(ref: string, criteria: string | null, map: readonly VerifyCriterion[] | undefined): string | null {
  const numbers = criteriaNumbers(criteria);
  const given = map ?? [];
  if (numbers.length === 0) {
    if (given.length === 0) return null;
    return `${ref}'s acceptance criteria have no numbered line, so its Verify ask takes no criteria map: leave \`criteria\` out and ask again.`;
  }
  if (!map) return `${ref}'s acceptance criteria are numbered (${listed(numbers)}), so its Verify ask needs \`criteria\`: one entry for each, giving ${ENTRY_WORDS}. No Verify was asked for.`;
  const counts = new Map<number, number>();
  for (const e of given) counts.set(e.n, (counts.get(e.n) ?? 0) + 1);
  const why: string[] = [];
  const missing = numbers.filter((n) => !counts.has(n));
  if (missing.length) why.push(`no entry for ${missing.length === 1 ? "criterion" : "criteria"} ${listed(missing)}`);
  const unknown = [...counts.keys()].filter((n) => !numbers.includes(n));
  if (unknown.length) why.push(`${listed(unknown)} ${unknown.length === 1 ? "is no criterion" : "are no criteria"} of ${ref}`);
  const twice = [...counts].filter(([, c]) => c > 1).map(([n]) => n);
  if (twice.length) why.push(`${listed(twice)} ${twice.length === 1 ? "has" : "have"} more than one entry`);
  const size = JSON.stringify(given).length;
  if (size > CRITERIA_MAP_MAX) why.push(`the map runs to ${size.toLocaleString("en-GB")} characters, past the ${CRITERIA_MAP_MAX.toLocaleString("en-GB")} the proof beside it may take`);
  if (why.length === 0) return null;
  return `Your criteria map doesn't fit ${ref}'s numbered acceptance criteria (${listed(numbers)}): ${why.join("; ")}. Give one entry for each numbered criterion, ${ENTRY_WORDS}. No Verify was asked for.`;
}

/** The map as the change record shows it: one line an entry, in the criteria's order. */
export function criteriaMapLines(map: readonly VerifyCriterion[]): string[] {
  return [...map].sort((a, b) => a.n - b.n).map((e) => `${e.n}. shown by: ${e.shownBy} — at the base: ${e.atBase}`);
}
