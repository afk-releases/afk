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
 *
 * A round that refused a pass so keeps the rules it refused for (AFK-13126),
 * and a later pass in it carries, in `meets`, why the change meets each.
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

/** Why the change meets a rule after all, as a pass after a refusal gives it (AFK-13126). */
export interface MeetsReason {
  /** The rule, with the policy that states it, as a minor note names one. */
  rule: string;
  why: string;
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

/** Whether two clause rules are one. */
const sameRule = (a: ClauseRule, b: ClauseRule) => a.policy === b.policy && a.heading === b.heading;

/** The rules carrying the clause that `meets` gives a reason for, each read as a note's `rule` is, so one decider reads both. */
function rulesMet(meets: readonly MeetsReason[], policies: readonly PolicyDoc[]): ClauseRule[] {
  const found = clauseNotes(
    meets.map((m) => ({ rule: m.rule, note: m.why })),
    policies,
  );
  return found.flatMap((f) => f.rules).filter((r, i, all) => all.findIndex((x) => sameRule(x, r)) === i);
}

const ruleWords = (rules: readonly ClauseRule[]) => rules.map((r) => `${r.policy} ${r.heading}`).join("; ");

/** The sentence naming the notes a pass can't carry as given. */
function notesSentence(found: readonly { note: MinorNote; rules: ClauseRule[] }[]): string {
  const one = found.length === 1;
  const named = found.map(({ note, rules }) => `"${note.rule}" (${ruleWords(rules)})`).join(", ");
  return `a pass can't carry ${one ? "this minor note" : "these minor notes"} as given: ${named} ${one ? "names a rule whose statement sends" : "name rules whose statements send"} a change back however small.`;
}

/** The sentence naming the rules an earlier call in the round was refused for, `after` the notes' sentence or alone. */
function owedSentence(owed: readonly ClauseRule[], after: boolean): string {
  return `${after ? "And this" : "This"} round already refused a pass for ${owed.length === 1 ? "a rule" : "rules"} sending a change back however small: ${ruleWords(owed)}.`;
}

/**
 * Why a change Verify's pass can't be recorded: `found`, its notes naming a
 * rule that sends a change back however small with no reason in `meets`, and
 * `owed`, the rules an earlier call in the round was refused for that it
 * gives no reason for either.
 */
export function clauseNotesRefusal(found: readonly { note: MinorNote; rules: ClauseRule[] }[], owed: readonly ClauseRule[] = []): string {
  const note = found.length === 1 ? "that note" : found.length + owed.length > 1 ? "each note" : "the note";
  const fix = `Send the change back with ${note} as a finding, or, where the change meets the rule after all, pass it with \`meets\` giving, for each rule, why the change meets it (\`{ rule, why }\`), with or without the note: a pass that drops the note or rewords it still owes that reason.`;
  return [found.length ? notesSentence(found) : "", owed.length ? owedSentence(owed, found.length > 0) : "", fix].filter(Boolean).join(" ");
}

/**
 * What a pass still owes a reason for (AFK-13126): `found`, its own notes
 * naming a rule carrying the clause that `meets` doesn't cover, each with
 * only those rules, and `owed`, the rules the round refused a pass for
 * earlier that neither `meets` nor `found` covers.
 */
export function unmetRules(
  notes: readonly MinorNote[],
  meets: readonly MeetsReason[],
  refused: readonly ClauseRule[],
  policies: readonly PolicyDoc[],
): { found: { note: MinorNote; rules: ClauseRule[] }[]; owed: ClauseRule[] } {
  const met = meets.length ? rulesMet(meets, policies) : [];
  const unmet = (rules: readonly ClauseRule[]) => rules.filter((r) => !met.some((m) => sameRule(m, r)));
  const found = clauseNotes(notes, policies)
    .map((f) => ({ note: f.note, rules: unmet(f.rules) }))
    .filter((f) => f.rules.length > 0);
  const named = found.flatMap((f) => f.rules);
  return { found, owed: unmet(refused).filter((r) => !named.some((x) => sameRule(x, r))) };
}

/**
 * What the round's `note` records: what was weighed first, since the range
 * gate shows a note's first 500 characters, then one `Minor note (<rule>):`
 * line for each, then one `Meets <rule> after all:` line for each reason
 * (AFK-13126), so every reader of `note` reads prose as before.
 */
export function foldMinorNotes(note: string | undefined, notes: readonly MinorNote[] | undefined, meets?: readonly MeetsReason[]): string | undefined {
  const lines = [
    ...(notes ?? []).map((n) => (n.rule?.trim() ? `Minor note (${n.rule.trim()}): ${n.note}` : `Minor note: ${n.note}`)),
    ...(meets ?? []).map((m) => `Meets ${m.rule.trim()} after all: ${m.why.trim()}`),
  ];
  if (!lines.length) return note;
  return [note?.trim(), lines.join("\n")].filter(Boolean).join("\n\n");
}
