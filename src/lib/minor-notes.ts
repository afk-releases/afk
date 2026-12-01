/**
 * A Verify's minor notes (AFK-10568): what a pass records beside what it
 * weighed, each naming the rule it departs from where it departs from one,
 * and the refusal a change Verify's pass meets where a note names a rule
 * whose statement sends a change back however small.
 *
 * Which rules carry that clause is read from each statement as `policyShape`
 * gives it, core and parts, never from a list of numbers, so a rule that
 * gains or drops the words needs no change here. Which rule a note names is
 * read by `headingsCited`, the decider `read_rule_use` reads a finding's
 * `rule` with (2.8).
 */

import { headingsCited, policyShape } from "./policies";
import { titlesOf } from "./rule-use";
import type { PolicyDoc } from "./policy-titles";

/** One minor note, as `record_verify` takes it. */
export interface MinorNote {
  /** The rule it departs from, with the policy that states it; absent where it departs from none. */
  rule?: string;
  note: string;
}

/** The words in a rule's statement that send a change back however small the gap. */
const HOWEVER_SMALL = /\bhowever small\b/i;

/** A rule whose statement sends a change back however small, as a refusal names it. */
export interface ClauseRule {
  policy: string;
  heading: string;
}

/** Every rule of every shaped policy whose statement carries the clause, each with the line its heading is on. */
function clauseRulesOf(p: PolicyDoc): { heading: string; line: number }[] {
  const shape = policyShape(p.content);
  if (!shape) return [];
  return [...shape.core, ...shape.parts].flatMap((s) => s.rules).filter((r) => r.statement !== null && HOWEVER_SMALL.test(r.statement));
}

/**
 * The notes that name a rule whose statement sends a change back however
 * small, each with the rules it names so. A `rule` naming no policy by any of
 * its titles is read as citing each policy in turn, its title put before it,
 * so a bare number can't slip past. A note naming no rule names none.
 */
export function clauseNotes(notes: readonly MinorNote[], policies: readonly PolicyDoc[]): { note: MinorNote; rules: ClauseRule[] }[] {
  const withClause = policies.map((p) => ({ p, titles: titlesOf(p.title), rules: clauseRulesOf(p) })).filter((x) => x.rules.length > 0);
  if (withClause.length === 0) return [];
  const out: { note: MinorNote; rules: ClauseRule[] }[] = [];
  for (const note of notes) {
    const text = note.rule?.trim();
    if (!text) continue;
    const namesAny = policies.some((p) => headingsCited(text, p.content, titlesOf(p.title)) !== null);
    const rules: ClauseRule[] = [];
    for (const { p, titles, rules: carrying } of withClause) {
      const cited = headingsCited(namesAny ? text : `${p.title} ${text}`, p.content, titles);
      for (const h of cited?.headings ?? []) {
        const r = carrying.find((c) => c.line === h.line);
        if (r && !rules.some((x) => x.policy === p.title && x.heading === r.heading)) rules.push({ policy: p.title, heading: r.heading });
      }
    }
    if (rules.length) out.push({ note, rules });
  }
  return out;
}

/** Why a change Verify's pass can't be recorded with these notes: each names a rule that sends a change back however small. */
export function clauseNotesRefusal(found: readonly { note: MinorNote; rules: ClauseRule[] }[]): string {
  const named = found.map(({ note, rules }) => `"${note.rule}" (${rules.map((r) => `${r.policy} ${r.heading}`).join("; ")})`).join(", ");
  return `a pass can't carry ${found.length === 1 ? "this minor note" : "these minor notes"}: ${named} ${found.length === 1 ? "names a rule whose statement sends" : "name rules whose statements send"} a change back however small. Send the change back with ${found.length === 1 ? "that note" : "each note"} as a finding, or, where the change meets the rule after all, pass it without ${found.length === 1 ? "the note" : "them"}.`;
}

/**
 * What the round's `note` records: what was weighed first, since the range
 * gate shows a note's first 500 characters, then one `Minor note (<rule>):`
 * line for each, so every reader of `note` reads prose as before.
 */
export function foldMinorNotes(note: string | undefined, notes: readonly MinorNote[] | undefined): string | undefined {
  if (!notes?.length) return note;
  const lines = notes.map((n) => (n.rule?.trim() ? `Minor note (${n.rule.trim()}): ${n.note}` : `Minor note: ${n.note}`));
  return [note?.trim(), lines.join("\n")].filter(Boolean).join("\n\n");
}
