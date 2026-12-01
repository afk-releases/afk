/**
 * What a policy's rule texts hold (AFK-6573, P8 of AFK-3316's plan): how long
 * each is, and the evidence a write adds to one. A rule's text holds what it
 * requires and why; dated cases, commit ids and "until AFK-n" lines go in the
 * record its section links, so a write that adds one to a rule is warned.
 * Since AFK-9071 (P13) a rule's statement is one sentence of what it
 * requires, so a write that leaves one with more sentences than it had is
 * warned too. The warning names the kinds and the rules, never a value or a
 * size, and never refuses.
 */

import { headingsOf, statementOf, type Heading } from "./policies";

/** A rule: a `###` (or deeper) heading and its text, up to the next heading. */
export interface RuleText {
  heading: string;
  /** What a rule is matched by across versions: its leading number where it has one, else its whole heading text. */
  key: string;
  line: number;
  text: string;
}

/** A heading's leading number, as `1.2.1` of "1.2.1 A briefing". */
const LEADING_NUMBER = /^(\d+(?:\.\d+)*)\.?(?=\s|$)/;

/**
 * The key a heading is matched by in another version of its policy: a
 * numbered rule's number is its name and stays when its words are reworded,
 * and a heading with none is matched by its whole text.
 */
export function headingKey(text: string): string {
  const n = LEADING_NUMBER.exec(text)?.[1];
  return n ? `#${n}` : text.replace(/[*_`]/g, "").trim().toLowerCase();
}

/** A heading as the warning names it: without its leading number. */
function headingName(text: string): string {
  return text.replace(LEADING_NUMBER, "").trim() || text;
}

/** The text from a heading's line up to the next heading of any level, or to the end. */
export function textUnder(lines: string[], headings: Heading[], h: Heading): string {
  const next = headings.find((n) => n.line > h.line);
  return lines.slice(h.line, next ? next.line : lines.length).join("\n").trimEnd();
}

/** Every rule of a policy, in its order. */
export function rulesOf(content: string): RuleText[] {
  const lines = content.split("\n");
  const headings = headingsOf(content);
  return headings
    .filter((h) => h.level >= 3)
    .map((h) => ({ heading: h.text, key: headingKey(h.text), line: h.line, text: textUnder(lines, headings, h) }));
}

/** A rule's statement, its `>` lines as written, or null where it opens with none. */
export function statementIn(rule: RuleText): string | null {
  const lines = rule.text.split("\n");
  return statementOf(lines, 0, lines.length);
}

/** Words whose full stop ends no sentence: "e.g. a copy" is one. */
const ABBREVIATIONS = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf)\.$/i;

/** A sentence's end: a full stop, question mark or exclamation mark, any closing marks after it, then a space or the end. */
const SENTENCE_END = /[.?!][)\]"'”’*_]*(?=\s|$)/g;

/**
 * How many sentences a statement holds: its `>` marks and code spans aside,
 * a sentence ends at a full stop, question mark or exclamation mark followed
 * by a space or the statement's end, a listed abbreviation's stop aside, and
 * any words after the last end are one more. A version number such as 1.2.1
 * ends none, since no space follows its stops.
 */
export function sentencesIn(statement: string): number {
  const text = statement
    .split("\n")
    .map((l) => l.replace(/^ {0,3}>\s?/, ""))
    .join(" ")
    .replace(/`[^`]*`/g, "code")
    .trim();
  let count = 0;
  let from = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    if (ABBREVIATIONS.test(text.slice(0, m.index + 1))) continue;
    count++;
    from = m.index + m[0].length;
  }
  return count + (text.slice(from).trim() ? 1 : 0);
}

/** Each rule a write leaves with a statement of more than one sentence and more sentences than it had, a new statement counting from none, by heading without its number. */
export function statementsLengthened(before: string, after: string): string[] {
  const was = new Map<string, number>();
  for (const r of rulesOf(before)) {
    if (was.has(r.key)) continue;
    const s = statementIn(r);
    was.set(r.key, s === null ? 0 : sentencesIn(s));
  }
  const out: string[] = [];
  for (const r of rulesOf(after)) {
    const s = statementIn(r);
    if (s === null) continue;
    const n = sentencesIn(s);
    if (n > 1 && n > (was.get(r.key) ?? 0)) out.push(headingName(r.heading));
  }
  return out;
}

export type EvidenceKind = "date" | "commit" | "until";

const MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";

/** What counts as each kind of evidence. A commit id is a hex run that can't be a word: 7 to 40 characters, a digit and a letter among them, not part of a longer run or a UUID. */
const EVIDENCE: Record<EvidenceKind, RegExp> = {
  date: new RegExp(`\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)? ${MONTH}\\b|\\b${MONTH} \\d{1,2}(?:st|nd|rd|th)?\\b`, "g"),
  commit: /(?<![0-9A-Za-z_-])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9A-Za-z_-])/g,
  until: /\buntil\s+(?:\[?[A-Z][A-Z0-9]*-\d+)/gi,
};

const KINDS: EvidenceKind[] = ["date", "commit", "until"];

/** How many of each kind of evidence a text holds. */
export function evidenceIn(text: string): Record<EvidenceKind, number> {
  return Object.fromEntries(KINDS.map((k) => [k, text.match(EVIDENCE[k])?.length ?? 0])) as Record<EvidenceKind, number>;
}

/** Each rule a write adds evidence to, with the kinds it added: more of a kind in the rule after the write than before it, a new rule counting from none. */
export function evidenceAdded(before: string, after: string): { heading: string; kinds: EvidenceKind[] }[] {
  const was = new Map<string, Record<EvidenceKind, number>>();
  for (const r of rulesOf(before)) if (!was.has(r.key)) was.set(r.key, evidenceIn(r.text));
  const out: { heading: string; kinds: EvidenceKind[] }[] = [];
  for (const r of rulesOf(after)) {
    const now = evidenceIn(r.text);
    const then = was.get(r.key);
    const kinds = KINDS.filter((k) => now[k] > (then?.[k] ?? 0));
    if (kinds.length) out.push({ heading: headingName(r.heading), kinds });
  }
  return out;
}

const KIND_WORDS: Record<EvidenceKind, string> = { date: "a date", commit: "a commit id", until: "an \"until\" clause" };

function list(words: string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * The warning on a write to a policy that adds evidence to a rule's text, or
 * leaves a rule's statement longer than one sentence and longer than it was,
 * or null where it does neither. It names the kinds and the rules, and no
 * figure.
 */
export function evidenceWarning(before: string, after: string): string | null {
  const added = evidenceAdded(before, after);
  const long = statementsLengthened(before, after);
  const out: string[] = [];
  if (added.length) {
    const each = added.map((a) => `${list(a.kinds.map((k) => KIND_WORDS[k]))} to the rule "${a.heading}"`);
    out.push(`This write adds ${list(each)}. A rule's text holds what it requires and why; its dated cases, commit ids, "until" clauses and registers go in the record its section links.`);
  }
  if (long.length) {
    const rules = long.map((h) => `"${h}"`);
    out.push(
      `This write adds a sentence to the statement of ${long.length > 1 ? "the rules" : "the rule"} ${list(rules)}. A rule's statement is one sentence of what the rule requires; its why and the rest go in the rule's body, below the statement.`,
    );
  }
  return out.length ? out.join(" ") : null;
}
