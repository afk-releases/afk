/**
 * Which of a policy's rules change Verifies cited (AFK-3348, P4 of AFK-3316's
 * plan): what each pass reads before it decides on every rule no Verify
 * cited since the last one: made a guard, retired, or kept for what it
 * prevents. With no size cap on a policy, that review is what keeps one
 * small. Since AFK-6573 it shows each rule's and section's length and growth
 * since the policy as it stood then, as the cost of keeping a rule, and
 * states no limit; since AFK-6731, the rules that don't open with their
 * statement, which is what a Verify is quoted of a rule that has one; and
 * since AFK-9071, each statement's length, growth and sentences, and the
 * rules whose statement runs past the one sentence it holds; and since
 * AFK-12682, each section's prose and its growth, since a Verify is quoted
 * none of it and a requirement kept there goes unread.
 *
 * A policy's parts and rules come from `policyShape`, and which headings a
 * finding cites from `headingsCited`, both in `policies.ts`: nothing here
 * parses a policy.
 */

import { headingsCited, headingsOf, policyShape, proseLength, statementOf, type Heading } from "./policies";
import { POLICY_TITLES, type PolicyDoc } from "./policy-titles";
import { headingKey, rulesOf, sentencesIn, statementIn, textUnder } from "./rule-text";
import type { CitingFinding } from "./store/verifications";
import type { PassKind } from "./domain/sessions";

/** How many todos a heading's use names, newest first. */
export const RULE_USE_TODOS = 3;

/** How far back a read goes where the policy's pass never ran, in days. */
export const RULE_USE_DEFAULT_DAYS = 30;

/** The pass whose last stamp a policy's read starts from: the codebase pass for the Verification standard, the UX pass for the UX standard. */
export const RULE_USE_PASS: Record<string, PassKind> = {
  "verification standard": "architecture",
  "ux standard": "ux",
};

/** Every title a policy goes by, given any one of them: `Design system` and `DESIGN.md` are one policy. */
export function titlesOf(title: string): readonly string[] {
  const key = title.toLowerCase();
  return POLICY_TITLES.find((ts) => ts.some((t) => t.toLowerCase() === key)) ?? [title];
}

export interface HeadingUse {
  heading: string;
  /** How many findings cited it. */
  cited: number;
  /** When the newest of them ended; null where none did. */
  lastAt: string | null;
  /** The todos of the newest, by ref, distinct, newest first. */
  todos: string[];
  /** A section's or a rule's text now, in characters: the heading and all under it, a rule's to the next heading. */
  length?: number;
  /** How many characters it gained since the policy as it stood then (fewer where negative); null where no version of the policy was kept. */
  grew?: number | null;
  /** Where no section or rule of the policy then had its key: it grew by its whole length. */
  new?: true;
  /** A rule's statement now, in characters, its `>` marks included; absent on a section and on a rule with none. */
  statementLength?: number;
  /** How many characters its statement gained since the policy as it stood then, from none where the rule then had none; null where no version of the policy was kept. */
  statementGrew?: number | null;
  /** How many sentences its statement holds, as `sentencesIn` counts them: one is the shape. */
  sentences?: number;
}

export interface SectionUse extends HeadingUse {
  /** Where it is a part, the globs that bring it in; absent on the core. */
  part?: string[];
  /** Its prose now, in characters: what sits between its heading and its first rule, its `Applies to:` and record lines left out (`proseLength`). */
  proseLength: number;
  /** How many characters its prose gained since the policy as it stood then, from none where it had no such section; null where no version of the policy was kept. */
  proseGrew: number | null;
  rules: HeadingUse[];
}

export interface RuleUse {
  policy: string;
  docId: string;
  since: string;
  /** How many findings named the policy. */
  findings: number;
  sections: SectionUse[];
  /** Every rule no finding cited: a section's rules, or a section that holds none. */
  uncited: string[];
  /** Every rule, `###` or deeper, that doesn't open with its statement (AFK-6731), in the policy's order. A section holding no rule isn't one. */
  unstated: string[];
  /** Every rule whose statement holds more than one sentence (AFK-9071), in the policy's order: each pass trims it to one. */
  longStatements: string[];
  /** Every section holding no rule heading (AFK-12682), in the policy's order: a Verify is quoted it whole until its rules get headings and statements. */
  ruleless: string[];
  /** Findings that name the policy and cite none of its headings, newest first, with the numbers they wrote that name none. */
  unmatched: { todo: string; at: string; rule: string; numbers: string[] }[];
  /** Each number findings wrote that names no heading, with its use as a heading's: a rule cited before it had a heading of its own, or after it lost one. */
  numbersUnmatched: HeadingUse[];
  /** The version growth is read against: the newest at or before `since`, or the first where `since` comes before it (`first`); null where none was kept. */
  grownFrom: { version: number; at: string; first: boolean } | null;
}

/** The policy as it stood at `since`, as `docVersionAt` reads it. */
export interface PolicyThen {
  version: number;
  at: string;
  first: boolean;
  content: string;
}

/** A rule text as `unmatched` carries it: enough to see what it cited. */
const RULE_SHOWN = 300;

/**
 * The use of each of a policy's sections and rules by `findings` (newest
 * first, as `findingsCiting` reads them). A shaped policy's sections are its
 * core and parts, in its own order; one with no shape is read by its `##`
 * headings. A section's rules are the headings under it, `###` and deeper, and a finding
 * counts toward each heading it cites, section or rule, never rolled up.
 */
export function ruleUse(policy: PolicyDoc, since: string, findings: CitingFinding[], then: PolicyThen | null = null): RuleUse {
  const shape = policyShape(policy.content);
  const headings = headingsOf(policy.content);
  const sections: { heading: Heading; part?: string[] }[] = shape
    ? [...shape.core.map((c) => ({ line: c.line })), ...shape.parts.map((p) => ({ line: p.line, part: p.globs }))]
        .sort((a, b) => a.line - b.line)
        .map((s) => ({ heading: headings.find((h) => h.line === s.line)!, part: "part" in s ? s.part : undefined }))
    : headings.filter((h) => h.level === 2).map((heading) => ({ heading }));
  const uses = new Map<number | string, HeadingUse>();
  const useOf = (h: Heading | string) => {
    const key = typeof h === "string" ? h : h.line;
    let u = uses.get(key);
    if (!u) uses.set(key, (u = { heading: typeof h === "string" ? h : h.text, cited: 0, lastAt: null, todos: [] }));
    return u;
  };
  const count = (u: HeadingUse, f: CitingFinding) => {
    u.cited++;
    u.lastAt ??= f.at;
    if (u.todos.length < RULE_USE_TODOS && !u.todos.includes(f.todoRef)) u.todos.push(f.todoRef);
  };
  const missing = new Set<string>();
  const titles = titlesOf(policy.title);
  const unmatched: RuleUse["unmatched"] = [];
  let named = 0;
  for (const f of findings) {
    const citation = headingsCited(f.rule, policy.content, titles);
    if (!citation) continue;
    named++;
    for (const n of citation.unmatched) {
      missing.add(n);
      count(useOf(n), f);
    }
    if (citation.headings.length === 0) {
      unmatched.push({ todo: f.todoRef, at: f.at, rule: f.rule.length > RULE_SHOWN ? `${f.rule.slice(0, RULE_SHOWN)}…` : f.rule, numbers: citation.unmatched });
      continue;
    }
    for (const h of citation.headings) count(useOf(h), f);
  }
  const lines = policy.content.split("\n");
  const thenLengths = then ? lengthsOf(then.content) : null;
  const thenStatements = then ? statementLengthsOf(then.content) : null;
  const proseOf = proseFigures(then);
  const stated = (u: HeadingUse, text: string) => {
    const statement = statementIn({ heading: u.heading, key: headingKey(u.heading), line: 0, text });
    if (statement === null) return u;
    u.statementLength = statement.length;
    u.statementGrew = thenStatements ? statement.length - (thenStatements.get(headingKey(u.heading)) ?? 0) : null;
    u.sentences = sentencesIn(statement);
    return u;
  };
  const sized = (u: HeadingUse, text: string) => {
    u.length = text.length;
    const was = thenLengths?.get(headingKey(u.heading));
    u.grew = thenLengths ? u.length - (was ?? 0) : null;
    if (thenLengths && was === undefined) u.new = true;
    return u;
  };
  const out: SectionUse[] = sections.map(({ heading, part }, i) => {
    const end = sections[i + 1]?.heading.line ?? Infinity;
    const rules = headings
      .filter((h) => h.level >= 3 && h.line > heading.line && h.line < end)
      .map((h) => {
        const text = textUnder(lines, headings, h);
        return stated(sized(useOf(h), text), text);
      });
    const text = lines.slice(heading.line, Number.isFinite(end) ? end : lines.length).join("\n").trimEnd();
    return { ...sized(useOf(heading), text), ...(part ? { part } : {}), ...proseOf(heading.text, text), rules };
  });
  // The rules a pass decides on: a section's rules, or the section itself where it holds none.
  const uncited = out.flatMap((s) => (s.rules.length ? s.rules : [s])).filter((u) => u.cited === 0).map((u) => u.heading);
  const unstated = headings
    .filter((h) => h.level >= 3 && h.line > (sections[0]?.heading.line ?? Infinity))
    .filter((h) => statementOf(lines, h.line, headings.find((n) => n.line > h.line)?.line ?? lines.length) === null)
    .map((h) => h.text);
  const longStatements = out.flatMap((s) => s.rules).filter((r) => (r.sentences ?? 0) > 1).map((r) => r.heading);
  const ruleless = out.filter((s) => s.rules.length === 0).map((s) => s.heading);
  const numbersUnmatched = [...missing].map((n) => uses.get(n)!).sort((a, b) => b.cited - a.cited);
  const grownFrom = then ? { version: then.version, at: then.at, first: then.first } : null;
  return { policy: policy.title, docId: policy.id, since, findings: named, sections: out, uncited, unstated, longStatements, ruleless, unmatched, numbersUnmatched, grownFrom };
}

/** The length of each `##` section and each rule of a policy's text, by `headingKey`: a section to the next `##`, a rule to the next heading. */
function lengthsOf(content: string): Map<string, number> {
  const lines = content.split("\n");
  const headings = headingsOf(content);
  const out = new Map<string, number>();
  for (const h of headings.filter((h) => h.level === 2)) {
    const next = headings.find((n) => n.line > h.line && n.level <= 2);
    const key = headingKey(h.text);
    if (!out.has(key)) out.set(key, lines.slice(h.line, next ? next.line : lines.length).join("\n").trimEnd().length);
  }
  for (const r of rulesOf(content)) if (!out.has(r.key)) out.set(r.key, r.text.length);
  return out;
}

/** A section's prose figures (AFK-12682): its prose now, and what it gained since the policy as it stood then, from none where then it had no such section. */
function proseFigures(then: PolicyThen | null): (heading: string, text: string) => { proseLength: number; proseGrew: number | null } {
  const was = then ? proseLengthsOf(then.content) : null;
  return (heading, text) => {
    const now = proseLength(text);
    return { proseLength: now, proseGrew: was ? now - (was.get(headingKey(heading)) ?? 0) : null };
  };
}

/** The length of each `##` section's prose in a policy's text, by `headingKey`, as `proseLength` reads it. */
function proseLengthsOf(content: string): Map<string, number> {
  const lines = content.split("\n");
  const headings = headingsOf(content);
  const out = new Map<string, number>();
  for (const h of headings.filter((h) => h.level === 2)) {
    const next = headings.find((n) => n.line > h.line && n.level <= 2);
    const key = headingKey(h.text);
    if (!out.has(key)) out.set(key, proseLength(lines.slice(h.line, next ? next.line : lines.length).join("\n")));
  }
  return out;
}

/** The length of each rule's statement in a policy's text, by `headingKey`; a rule with none is absent. */
function statementLengthsOf(content: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rulesOf(content)) {
    const s = statementIn(r);
    if (s !== null && !out.has(r.key)) out.set(r.key, s.length);
  }
  return out;
}
