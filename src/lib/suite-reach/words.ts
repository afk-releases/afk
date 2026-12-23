import { names, passageNames, REFUSED_LINES } from "../code-health/record";

/**
 * What the suite reach gate (AFK-14849) says: the clause the briefing's
 * Landing lines and `wait_for`'s description give it, how a commit message
 * explains an import it reads, and its refusal. A leaf of its own, so the
 * briefing reads the words without loading the gate.
 */

/** The short name a commit message names to explain an import that widens a module. */
export const SUITE_REACH_NAME = "suite reach";

/** What `wait_for`'s description and the briefing's Landing lines say a Verify ask refuses on suite reach, after `LISTED_RISE`. */
export const SUITE_REACH_RISE = `and, where such a check has a whole run with its files timed, one that adds a run-time import to a module whose change reaches more than half that run's time, of a module whose change reached half or less of it at the merge base and reaches more at the head, unless one paragraph or list item of a commit message names the imported module's whole path and "${SUITE_REACH_NAME}"`;

/** One import that widens the module it imports, as the gate names it. */
export interface Widening {
  importer: string;
  imported: string;
  importerShare: number;
  base: number;
  head: number;
}

/** Whether a commit message explains an import: one paragraph or list item names the imported module's whole path and "suite reach". */
export function explainsImport(message: string, w: Pick<Widening, "imported">): boolean {
  return passageNames(message, (p) => names(p, w.imported), [SUITE_REACH_NAME]);
}

/** The widening imports no message among `messages` explains. */
export function unexplainedImports(widening: readonly Widening[], messages: readonly string[]): Widening[] {
  return widening.filter((w) => !messages.some((m) => explainsImport(m, w)));
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

/** An import as the gate names it: the importer, the module and both figures. */
export function wideningLine(w: Widening): string {
  return `\`${w.importer}\` (${percent(w.importerShare)} at the head) imports \`${w.imported}\` at run time, which takes it from ${percent(w.base)} of the suite's time at the merge base to ${percent(w.head)} at the head`;
}

/** Why a Verify ask is refused before its round for an import that widens a module, which no commit message explains. */
export function suiteReachRefusal(left: readonly Widening[], run: string): string {
  const lines = left.slice(0, REFUSED_LINES).map((w) => `- ${wideningLine(w)}.`);
  if (left.length > REFUSED_LINES) lines.push(`- and ${(left.length - REFUSED_LINES).toLocaleString("en-GB")} more`);
  return [
    `afk's suite reach reading, by reach.mjs's run-time import graph at the merge base and the head weighted by ${run}, found ${left.length === 1 ? "an import" : `${left.length} imports`} this branch adds to a module whose change reaches more than half the suite's time, taking the module ${left.length === 1 ? "it imports" : "each imports"} from half or less to more, which rule 6.11 sends back, and no commit message on the branch explains ${left.length === 1 ? "it" : "them"}. No Verify was asked for.`,
    ...lines,
    `Move the names the importer takes into a leaf of their own topic, which the importer and every other user take them from, never through a re-export (rules 6.9 and 6.11), or, where they can't move, say why in a commit message: one paragraph or list item naming the imported module's whole path and "${SUITE_REACH_NAME}", with both figures, for your Verify to judge against rule 6.11. Push again and ask for your Verify again.`,
  ].join("\n");
}
