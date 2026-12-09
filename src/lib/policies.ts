/**
 * A product's policies (AFK-1742, T1 of AFK-1676's plan): the documents a
 * change is judged against before it lands, which every session on the
 * product is briefed with by id.
 *
 * The briefing's document list is the tree, and the tree leaves every role's
 * own documents out (AFK-374), so until this a Do never saw the Security
 * standard it was judged against. A policy is found by its title on the
 * product, whether a role owns it or it sits in the tree: one product's UX
 * standard is the UX manager's, afk's is in the tree. The Ops policy and the
 * Balance standard are not here: they license acts and order upkeep, rather
 * than judge a code change.
 *
 * A policy is read from the store, never from a repo's `docs/store/` copy,
 * which can lag it (AFK-1728).
 */

import { pathMatcher } from "./path-match";
import type { PolicyDoc } from "./policy-titles";
import { QUALITY_REGISTER_TITLE } from "./domain/sessions";

export { POLICY_TITLE_KEYS, POLICY_TITLES, type PolicyDoc } from "./policy-titles";

/**
 * A canonical document that grows past one read stops being read (AFK-1602).
 * `read_doc` hands back the whole document, and once that result is too large
 * for the CLI it is saved to a file instead, so every session that consults it
 * reads it in slices or not at all. *Session lifecycle* and *Entity model* both
 * got there by sessions appending corrections, about 8,000 characters a day,
 * and AFK-1552 split them; nothing said anything at the write. A 39k part
 * reads whole and the 117k–220k originals spilled, so 50k warns with headroom.
 *
 * Only the trees: a todo's attachments and a session's own documents are one
 * pass's, and stop growing with it. Every write past the line warns, not only
 * the one that crosses it, since one already over is the case to fix. A
 * role's document is found by its title as one page (`ROLE_DOCS`), so it is
 * trimmed rather than split, as AFK-570's Roadmap rule already does.
 */
export const DOC_SPLIT_AT = 50_000;

/**
 * What one `read_doc` returns whole: {@link DOC_SPLIT_AT}, the line past
 * which read_doc's result spills to a file (AFK-8997). A
 * policy with no shape past it is briefed by its contents and read by
 * section, and a section of a shaped one past it is warned at the write. No
 * text an agent is served states it (AFK-3345): a stated cap becomes the
 * thing managed.
 */
export const POLICY_WHOLE_LIMIT = DOC_SPLIT_AT;

/** How many headings a long policy's contents name before saying how many more. */
export const POLICY_CONTENTS_LIMIT = 60;

export interface Heading {
  level: number;
  text: string;
  /** The line it is on, from 0. */
  line: number;
}

/** A markdown document's ATX headings, outside fenced code. */
export function headingsOf(content: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  content.split("\n").forEach((raw, line) => {
    const fenceMark = /^\s*(```|~~~)/.exec(raw);
    if (fenceMark) {
      if (fence === null) fence = fenceMark[1];
      else if (fence === fenceMark[1]) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (m) out.push({ level: m[1].length, text: m[2].trim(), line });
  });
  return out;
}

/** A heading as a section name is compared: no leading #s, no inline marks (`*`, `_`, backticks), trimmed, case-folded. */
function sectionKey(text: string): string {
  return text
    .replace(/^#+\s*/, "")
    .replace(/[*_`]/g, "")
    .trim()
    .toLowerCase();
}

/** A section asked for by number alone: `1.2`, `1.2.`, `3`. */
const NUMBER_ASKED = /^(\d+(?:\.\d+)*)\.?$/;

/** A heading's leading number, its dot optional: `1.2` of "1.2 The Do's proof", `3` of "3. What…". */
function leadingNumber(key: string): string | null {
  return /^(\d+(?:\.\d+)*)\.?(?=\s|$)/.exec(key)?.[1] ?? null;
}

/**
 * The headings a section name picks out, by the first of three tests that any
 * heading meets (AFK-3319): its whole text; its leading number, where a number
 * alone was asked; or its opening words, at a word boundary. A number alone
 * never matches by opening words, since a rule's number is its name and `1.2`
 * is never `1.2.1`.
 */
function headingsNamed(headings: Heading[], section: string): { matches: Heading[]; exact: boolean } {
  const key = sectionKey(section);
  const exact = headings.filter((h) => sectionKey(h.text) === key);
  if (exact.length > 0 || key === "") return { matches: exact, exact: true };
  const number = NUMBER_ASKED.exec(key)?.[1];
  if (number !== undefined) {
    return { matches: headings.filter((h) => leadingNumber(sectionKey(h.text)) === number), exact: false };
  }
  const bounded = /\w$/.test(key);
  const matches = headings.filter((h) => {
    const k = sectionKey(h.text);
    return k.startsWith(key) && (!bounded || !/^\w/.test(k.slice(key.length)));
  });
  return { matches, exact: false };
}

/** A section found: the heading named and what sits under it. */
export interface Section {
  text: string;
  heading: Heading;
  /** How many more headings carry the same text; the first is the one returned. */
  repeats: number;
}

/**
 * One section of a document: the heading named and everything under it, up
 * to the next heading at its level or above. A heading is named by its whole
 * text, or failing that by its leading number or its opening words, where
 * exactly one heading's text qualifies. The first of several headings with
 * the same text wins, and `repeats` says how many more there are. Where
 * headings with different texts qualify, `candidates` names them and nothing
 * is read; null where none does.
 */
export function sectionOf(content: string, section: string): Section | { candidates: Heading[] } | null {
  const headings = headingsOf(content);
  const { matches, exact } = headingsNamed(headings, section);
  if (matches.length === 0) return null;
  const heading = matches[0];
  if (!exact && matches.some((h) => sectionKey(h.text) !== sectionKey(heading.text))) return { candidates: matches };
  const next = headings.find((h) => h.line > heading.line && h.level <= heading.level);
  const lines = content.split("\n");
  const text = lines.slice(heading.line, next ? next.line : lines.length).join("\n").trimEnd();
  return { text, heading, repeats: matches.length - 1 };
}

/** The headings a long policy is briefed by: its two shallowest levels where they fit, its shallowest alone where they don't. */
function contentsOf(content: string): string[] {
  const headings = headingsOf(content);
  if (headings.length === 0) return [];
  const levels = [...new Set(headings.map((h) => h.level))].sort((a, b) => a - b);
  // A document whose only # heading is its title is contents from the next level down.
  const top = levels[0] === 1 && headings.filter((h) => h.level === 1).length === 1 && levels.length > 1 ? levels[1] : levels[0];
  const deeper = levels.find((l) => l > top);
  const two = headings.filter((h) => h.level === top || h.level === deeper);
  const shown = two.length <= POLICY_CONTENTS_LIMIT ? two : headings.filter((h) => h.level === top);
  const listed = shown.slice(0, POLICY_CONTENTS_LIMIT).map((h) => `${"  ".repeat(h.level - top + 1)}- ${h.text}`);
  return shown.length > POLICY_CONTENTS_LIMIT
    ? [...listed, `  - …and ${shown.length - POLICY_CONTENTS_LIMIT} more`]
    : listed;
}

const ROLE_NAMES: Record<string, string> = {
  security_lead: "the Security lead's",
  tech_lead: "the tech lead's",
  ux_manager: "the UX manager's",
  product_manager: "the product manager's",
  ops_manager: "the ops manager's",
  delivery_lead: "the Delivery lead's",
  architect: "the architect's",
};

/**
 * The briefing's Policies block: empty where the product has none. A shaped
 * policy is listed by whether it has a scope, its core's headings and each
 * part's heading, with no glob, and read by part: `read_doc` with `paths`
 * names the parts a set of paths meets (AFK-13515). One with no shape as
 * before, by its contents where it is too long to read whole. No line states
 * a size (AFK-3345). `quoted` is for a change Verify, whose brief quotes the
 * parts its change touches (`verifyRulesBlock`): a shaped policy is listed
 * without its parts (AFK-8819).
 */
export function policiesBlock(policies: PolicyDoc[], { quoted = false }: { quoted?: boolean } = {}): string[] {
  if (policies.length === 0) return [];
  const lines = [
    "### Policies",
    "The documents a change here is judged against. Work from them, and expect your change to be verified against them before it lands. Read them from the store with `read_doc`, never from a repo's copy, which can lag.",
  ];
  for (const p of policies) {
    lines.push(...policyLines(p, quoted));
    if (p.reference) lines.push(`  - Beside it: its ${p.reference.title} (doc_id: ${p.reference.id}), ${referenceWords(p.title)}. Read both; where they disagree, the ${p.title} holds.`);
  }
  return lines;
}

/** What a policy's reference holds, as the line beside it says (AFK-7225). */
function referenceWords(policy: string): string {
  return policy === QUALITY_REGISTER_TITLE ? "what holds each of its qualities at landing and what reads it in production" : "the names and detail its rules cover";
}

/** One policy as the briefing lists it: whole, by part, or by its contents. */
function policyLines(p: PolicyDoc, quoted: boolean): string[] {
  const owner = p.roleJob ? `, ${ROLE_NAMES[p.roleJob] ?? p.roleJob}` : "";
  const shape = policyShape(p.content);
  if (shape) {
    // A change Verify's brief quotes the parts its change touches, so it isn't sent to find them (AFK-8819).
    const find = quoted ? "" : ", and `read_doc` with `paths` (and `repo`, where the product has more than one) names the parts those paths meet";
    return [
      `- ${p.title} (doc_id: ${p.id}${owner}). ${briefedScope(shape.appliesTo)} Read it by part: \`read_doc\` with \`section\` naming a heading reads that section${find}. Its core holds for every change it applies to, and a part where your change touches its paths.`,
      `  - Core: ${shape.core.length ? shape.core.map((c) => c.heading).join("; ") : "none"}`,
      ...(quoted ? [] : shape.parts.map((part) => `  - Part: ${part.heading}`)),
    ];
  }
  if (p.content.length <= POLICY_WHOLE_LIMIT) return [`- ${p.title} (doc_id: ${p.id}${owner})`];
  return [
    `- ${p.title} (doc_id: ${p.id}${owner}; too long to read whole: \`read_doc\` with \`section\` naming a heading reads that section). Its contents:`,
    ...contentsOf(p.content),
  ];
}

/**
 * A policy's shape (AFK-3345, *The shape a policy takes* in AFK-3316's plan):
 *
 * - what it applies to: an `Applies to:` line before its first heading, its
 *   globs in backticks separated by commas; every change where there is none;
 * - its parts: each `##` heading whose first non-blank line is such a line;
 * - its core: every other `##` heading, met wherever the policy applies.
 *
 * A glob matches as a check's `paths:` does (`pathMatcher`), in the repo the
 * change is on; written `<repo>:<glob>`, only in that repo. Rules are the
 * `###` and deeper headings inside a section, and come with it. A rule's
 * statement (AFK-6731) is a blockquote, lines starting `>`, that is the first
 * thing under its heading: what the rule requires, in one sentence (AFK-9071).
 */
export interface PolicySection {
  heading: string;
  /** The section word for word: its heading and everything under it, to the next `##` or shallower. */
  text: string;
  /** The line its heading is on, from 0. */
  line: number;
  /** Its rules, in order: each heading at `###` or deeper, its text running to the next heading of any level. */
  rules: PolicyRule[];
  /** The section as a Verify is quoted it (AFK-12682): its heading, its record line, and each rule's heading with its statement, or with `NO_STATEMENT` where it has none; nothing of its prose or a rule's body. A section with no rule is quoted whole, its `Applies to:` line aside. */
  quoted: string;
}

export interface PolicyRule {
  heading: string;
  line: number;
  /** The rule's statement, its `>` lines as written; null where it has none. */
  statement: string | null;
}

/** A blockquote line, as markdown reads one: up to three spaces, then `>`. */
const QUOTE_LINE = /^ {0,3}>/;

/**
 * The statement of the rule whose heading is on line `heading`, its text
 * running to line `end`: the `>` lines of a blockquote that is the first
 * thing under the heading, or null where something else comes first.
 */
export function statementOf(lines: string[], heading: number, end: number): string | null {
  let i = heading + 1;
  while (i < end && lines[i].trim() === "") i++;
  const from = i;
  while (i < end && QUOTE_LINE.test(lines[i])) i++;
  return i > from ? lines.slice(from, i).join("\n") : null;
}

/** What a Verify is quoted under the heading of a rule with no statement, in place of its body (AFK-12682). */
export const NO_STATEMENT = "(No statement yet: read it whole with read_doc.)";

/** A section's record line (AFK-12682): a line starting `Record:` above its first rule, which names the record its evidence goes to. */
const RECORD_LINE = /^\s*Record:/;

/**
 * A section's rules, and the section as a Verify is quoted it (AFK-12682):
 * its heading, the first record line above its first rule, and each rule's
 * heading with its statement under it, or `NO_STATEMENT` where it has none.
 * The prose above the first rule and every rule's body are left out, so no
 * text grows in what a Verify is handed but a heading or a statement. A
 * section with no rule heading at all, such as a starter text's numbered
 * list adopted as it stands, is quoted whole but for its `Applies to:` line,
 * so its rules still reach a Verify until they are given headings.
 */
function rulesIn(lines: string[], headings: Heading[], start: number, end: number): { rules: PolicyRule[]; quoted: string } {
  const inside = headings.filter((h) => h.level >= 3 && h.line > start && h.line < end);
  if (inside.length === 0) return { rules: [], quoted: lines.slice(start, end).filter((l) => !appliesLineOf(l)).join("\n").trimEnd() };
  const rules: PolicyRule[] = [];
  const record = lines.slice(start + 1, inside[0]?.line ?? end).find((l) => RECORD_LINE.test(l));
  const out = [lines[start], ...(record ? [record.trim()] : [])];
  for (const h of inside) {
    const next = headings.find((n) => n.line > h.line)?.line ?? lines.length;
    const statement = statementOf(lines, h.line, Math.min(next, end));
    rules.push({ heading: h.text, line: h.line, statement });
    out.push(lines[h.line], "", statement ?? NO_STATEMENT, "");
  }
  return { rules, quoted: out.join("\n").trimEnd() };
}

/**
 * The length of a section's prose (AFK-12682), given its text from its `##`
 * heading: what sits between the heading and its first rule, its `Applies
 * to:` and record lines left out, which `read_rule_use` reads since a Verify
 * is quoted none of it.
 */
export function proseLength(sectionText: string): number {
  const lines = sectionText.split("\n");
  const first = headingsOf(sectionText).find((h) => h.line > 0)?.line ?? lines.length;
  return lines
    .slice(1, first)
    .filter((l) => !RECORD_LINE.test(l) && !appliesLineOf(l))
    .join("\n")
    .trim().length;
}

export interface PolicyPart extends PolicySection {
  /** Every glob the part applies to: its own, and those of each part it takes (AFK-11679). */
  globs: string[];
  /** The globs its own `Applies to:` line writes in backticks. */
  own: string[];
  /** The parts its line takes by name, as written: `part "<heading>"`. */
  takes: string[];
}

export interface PolicyShape {
  /** Null where the policy applies to every change. */
  appliesTo: string[] | null;
  core: PolicySection[];
  parts: PolicyPart[];
}

/** One `Applies to:` line's globs, or null where the line isn't one. A line naming none matches nothing. */
function appliesToOf(line: string): string[] | null {
  return appliesLineOf(line)?.globs ?? null;
}

/**
 * A part named on an `Applies to:` line (AFK-11679): `part "<heading>"`,
 * outside backticks, in straight or curly quotes, so no glob, which is
 * backticked, and no `<repo>:` prefix, which is inside one, can take it.
 */
const PART_NAMED = /\bpart\s+(?:"([^"\n]+)"|“([^”\n]+)”)/gi;

/** One `Applies to:` line's globs and the parts it takes by name, or null where the line isn't one. */
function appliesLineOf(line: string): { globs: string[]; takes: string[] } | null {
  const m = /^\s*Applies to:(.*)$/.exec(line);
  if (!m) return null;
  const globs = [...m[1].matchAll(/`([^`]+)`/g)].map((g) => g[1].trim()).filter(Boolean);
  const bare = m[1].replace(/`[^`]*`/g, " ");
  const takes = [...bare.matchAll(PART_NAMED)].map((t) => (t[1] ?? t[2]).trim()).filter(Boolean);
  return { globs, takes };
}

/** A section as a part, where its first non-blank line is an `Applies to:` line, its globs its own until `resolveTakes` reads the parts it takes. */
function partOf(section: PolicySection, first: string | undefined): PolicyPart | null {
  const applies = appliesLineOf(first ?? "");
  return applies ? { ...section, globs: applies.globs, own: applies.globs, takes: applies.takes } : null;
}

/**
 * Each part's globs with those of every part it takes by name, followed
 * through the parts those take, each once (AFK-11679). A name no part's
 * heading has takes nothing, and `policyWarning` names it.
 */
function resolveTakes(parts: PolicyPart[]): void {
  const byName = new Map(parts.map((p) => [sectionKey(p.heading), p]));
  for (const part of parts) {
    const seen = new Set<PolicyPart>([part]);
    const globs = [...part.own];
    const queue = [...part.takes];
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const taken = byName.get(sectionKey(name));
      if (!taken || seen.has(taken)) continue;
      seen.add(taken);
      globs.push(...taken.own);
      queue.push(...taken.takes);
    }
    part.globs = [...new Set(globs)];
  }
}

/** What a write is warned of the names a shaped policy's parts take that no part's heading has: none, or one sentence. */
function unknownTakesWords(shape: PolicyShape): string[] {
  const known = new Set(shape.parts.map((p) => sectionKey(p.heading)));
  const unknown = [...new Set(shape.parts.flatMap((p) => p.takes).filter((t) => !known.has(sectionKey(t))))];
  const one = unknown.length === 1;
  return unknown.length === 0 ? [] : [`${unknown.map((t) => `part "${t}"`).join(", ")} ${one ? "names" : "name"} no part of this policy, so ${one ? "it takes" : "they take"} no paths: a part's \`Applies to:\` line takes another's by its heading, word for word.`];
}

/**
 * The shape of a policy, or null where it has none: no policy-level
 * `Applies to:` and no part. Such a policy is listed, read and warned as
 * before.
 */
export function policyShape(content: string): PolicyShape | null {
  const lines = content.split("\n");
  const headings = headingsOf(content);
  let appliesTo: string[] | null = null;
  const firstHeading = headings[0]?.line ?? lines.length;
  for (const line of lines.slice(0, firstHeading)) {
    const globs = appliesToOf(line);
    if (globs) {
      appliesTo = globs;
      break;
    }
  }
  const core: PolicySection[] = [];
  const parts: PolicyPart[] = [];
  for (const h of headings) {
    if (h.level !== 2) continue;
    const next = headings.find((n) => n.line > h.line && n.level <= 2);
    const end = next ? next.line : lines.length;
    const text = lines.slice(h.line, end).join("\n").trimEnd();
    const first = lines.slice(h.line + 1, end).find((l) => l.trim() !== "");
    const section = { heading: h.text, text, line: h.line, ...rulesIn(lines, headings, h.line, end) };
    const part = partOf(section, first);
    if (part) parts.push(part);
    else core.push(section);
  }
  if (appliesTo === null && parts.length === 0) return null;
  // Every part is read before any takes another's globs, wherever in the policy it sits.
  resolveTakes(parts);
  return { appliesTo, core, parts };
}

const REPO_PREFIX = /^([A-Za-z0-9._-]+):(.+)$/;

/** The repo a glob is kept to, or null where it reads in any repo. */
export function globRepo(glob: string): string | null {
  return REPO_PREFIX.exec(glob)?.[1] ?? null;
}

/** Whether any of `paths`, in `repo`, is one `globs` names: a prefixed glob only in its own repo. */
export function globsMatch(globs: string[], repo: string, paths: string[]): boolean {
  return globsMatched(globs, repo, paths).length > 0;
}

/** Those of `globs`, as written, that name one of `paths` in `repo`: a prefixed glob only in its own repo. */
export function globsMatched(globs: string[], repo: string, paths: string[]): string[] {
  return globs.filter((g) => {
    const m = REPO_PREFIX.exec(g);
    if (m && m[1] !== repo) return false;
    // pathMatcher of no globs matches every path, so each is matched alone.
    return paths.some(pathMatcher([m ? m[2] : g]));
  });
}

/** What a change meets of a shaped policy. */
export interface PolicyReach {
  applies: boolean;
  /** The parts its paths touch, every part where they couldn't be read; none where it doesn't apply. */
  touched: PolicyPart[];
  untouched: PolicyPart[];
}

/**
 * Which of a shaped policy's parts a change touches: `paths` in `repo`, or
 * null where they couldn't be read, which meets every part.
 */
export function policyReach(shape: PolicyShape, repo: string, paths: string[] | null): PolicyReach {
  if (paths === null) return { applies: true, touched: shape.parts, untouched: [] };
  const applies = shape.appliesTo === null || globsMatch(shape.appliesTo, repo, paths);
  if (!applies) return { applies, touched: [], untouched: shape.parts };
  const touched = shape.parts.filter((p) => globsMatch(p.globs, repo, paths));
  return { applies, touched, untouched: shape.parts.filter((p) => !touched.includes(p)) };
}

/** What `read_doc` with `paths` answers on a shaped policy in place of its text (AFK-13515). */
export interface PartsMet {
  repo: string;
  applies: boolean;
  core: string[];
  /** The parts the paths meet, by heading: those a change Verify on them is quoted beside the core. */
  parts: string[];
  otherParts: string[];
  note: string;
}

/** Whether a shaped policy applies to `paths` in `repo`, its core and the parts they meet, by `policyReach`, as a change Verify's quoting decides it. */
export function partsMet(shape: PolicyShape, repo: string, paths: string[]): PartsMet {
  const reach = policyReach(shape, repo, paths);
  const core = shape.core.map((c) => c.heading);
  const note = reach.applies
    ? `A change touching these paths in ${repo} meets this policy's core and ${reach.touched.length ? "the parts in \`parts\`" : "no part"}: what a change Verify on it is quoted. Read any of them with \`read_doc\`, its heading as \`section\`.`
    : `This policy doesn't apply to these paths in ${repo}: none is a path its opening \`Applies to:\` line names, so neither its core nor any part holds for a change touching only them.`;
  return { repo, applies: reach.applies, core, parts: reach.touched.map((t) => t.heading), otherParts: reach.untouched.map((u) => u.heading), note };
}

function globList(globs: string[]): string {
  return globs.length ? globs.map((g) => `\`${g}\``).join(", ") : "no path";
}

/** What a shaped policy applies to as the briefing says it, naming no glob, which `read_doc` with `paths` reads in its place (AFK-13515). */
function briefedScope(appliesTo: string[] | null): string {
  return appliesTo === null ? "It applies to every change." : "It applies to the paths its opening `Applies to:` line names.";
}

function scopeOf(appliesTo: string[] | null): string {
  return appliesTo === null ? "every change" : `changes touching ${globList(appliesTo)}`;
}

/** A fence no backtick run inside `text` closes. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** The one line under each quoted policy saying how any of it is read whole (AFK-12682). */
export function readWholeLine(id: string): string {
  return `  Only each section's heading and record line and each rule's heading and statement are quoted, and a section with no rule whole. Any section or rule is read in full with \`read_doc\` (doc_id: ${id}), its heading, number or name as \`section\`, where the diff needs it.`;
}

/**
 * The rules a change Verify's first message quotes (AFK-3345): for each
 * shaped policy, its core and the parts the branch's paths touch in the
 * round's repo, in a fenced block, each section as `rulesIn` quotes it: its
 * heading, its record line and each rule's heading and statement, and
 * nothing of its prose (AFK-12682). A line says how any of it is read whole,
 * and a line stands where a policy doesn't apply. Every part where the paths
 * couldn't be read (`unread` says why). A policy with no shape is left to the
 * briefing's Policies block, read as before. Empty where no policy is shaped.
 */
export function verifyRulesBlock(policies: PolicyDoc[], repo: string, paths: string[] | null, unread?: string): string[] {
  const shaped = policies.flatMap((p) => {
    const shape = policyShape(p.content);
    return shape ? [{ p, shape }] : [];
  });
  if (shaped.length === 0) return [];
  const lines = [
    `- The rules this change meets, of the policies read by part: each policy's core, and the parts this branch's paths in ${repo} touch. Read them before the diff; look up any other rule of theirs by \`section\` as the diff needs it.${paths === null ? ` This branch's paths couldn't be read${unread ? ` (${unread})` : ""}, so every part is quoted.` : ""}`,
  ];
  for (const { p, shape } of shaped) {
    const reach = policyReach(shape, repo, paths);
    if (!reach.applies) {
      lines.push(`- ${p.title} (doc_id: ${p.id}) doesn't apply to this change: it applies to ${scopeOf(shape.appliesTo)}, and this branch touches none of them in ${repo}.`);
      continue;
    }
    // In the document's own order, as its owner wrote it.
    const inOrder = [...shape.core, ...reach.touched].sort((a, b) => a.line - b.line);
    const parts = reach.touched.length ? `the parts ${reach.touched.map((t) => t.heading).join("; ")}` : "no part";
    const rest = reach.untouched.length ? ` Its other parts, not quoted, as this change touches none of their paths: ${reach.untouched.map((u) => u.heading).join("; ")}.` : "";
    const text = inOrder.map((s) => s.quoted).join("\n\n");
    const fence = fenceFor(text);
    lines.push(
      `- ${p.title} (doc_id: ${p.id}), in its owner's words, from the store as this round starts: its core (${shape.core.map((c) => c.heading).join("; ") || "none"}) and ${parts}.${rest}`,
      readWholeLine(p.id),
      `${fence}markdown`,
      text,
      fence,
    );
  }
  return lines;
}

/**
 * What a write to a policy is warned of (AFK-3345), never its size: a
 * section of a shaped one, core or part, that no longer returns in one
 * `read_doc`, to split by what triggers it; a policy with no shape that no
 * longer does, to give parts; and a `<repo>:` prefix naming no repo of the
 * product, which matches nothing. Null where there is nothing to say.
 * `repos` is null where the product's repos aren't known, and then no prefix
 * is judged.
 */
export function policyWarning(content: string, repos: string[] | null): string | null {
  const shape = policyShape(content);
  const said: string[] = [];
  if (!shape) {
    if (content.length > POLICY_WHOLE_LIMIT)
      said.push("This policy no longer returns in one read_doc, so a session reads it in slices or not at all. Give it parts by what triggers them: `## ` headings whose first line is `Applies to:` and the globs of the paths that bring each in, leaving under headings without one only what every change meets.");
    return said.length ? said.join(" ") : null;
  }
  const long = [...shape.core, ...shape.parts].filter((s) => s.text.length > POLICY_WHOLE_LIMIT).map((s) => s.heading);
  if (long.length)
    said.push(`${long.map((h) => `"${h}"`).join(", ")} no longer ${long.length === 1 ? "returns" : "return"} in one read_doc, so a session reads ${long.length === 1 ? "it" : "them"} in slices or not at all. Split ${long.length === 1 ? "it" : "each"} by what triggers it: a part for each kind of change its rules bite on, with the globs of the paths that bring it in.`);
  said.push(...unknownTakesWords(shape));
  if (repos) {
    const known = new Set(repos);
    const globs = [...(shape.appliesTo ?? []), ...shape.parts.flatMap((p) => p.own)];
    const unknown = [...new Set(globs.filter((g) => {
      const r = globRepo(g);
      return r !== null && !known.has(r);
    }))];
    if (unknown.length)
      said.push(`${unknown.map((g) => `\`${g}\``).join(", ")} ${unknown.length === 1 ? "names" : "name"} no repo of this product (${repos.map((r) => `\`${r}\``).join(", ") || "none"}), so ${unknown.length === 1 ? "it matches" : "they match"} nothing: a part keyed only there is never quoted to a Verify.`);
  }
  return said.length ? said.join(" ") : null;
}

/** What a finding's `rule` text cites of one policy (AFK-3348). */
export interface Citation {
  /** Every heading it cites, once each, in the document's order. */
  headings: Heading[];
  /** The numbers it writes that name no heading. A quoted name that names none is a quotation, and is not listed. */
  unmatched: string[];
}

/** The rule numbers a text writes, in its forms: `§2 rule 11`, `section 3`, `§2.11`, `rule 2.11`, `2.11`, `1.1's`. */
function numbersCited(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  const take = (re: RegExp, as: (m: RegExpExecArray) => string) => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      out.push(as(m));
      return " ".repeat(String(args[0]).length);
    });
  };
  take(/§\s?(\d+)\s+rule\s+(\d+)\b/gi, (m) => `${m[1]}.${m[2]}`);
  take(/\bsection\s+(\d+(?:\.\d+)*)\b/gi, (m) => m[1]);
  take(/§\s?(\d+(?:\.\d+)*)\b/g, (m) => m[1]);
  // A dotted number standing alone: not the tail of a version (`0.1.74`) or a word (`v2.1`).
  take(/(?<![\w.])(\d+(?:\.\d+)+)(?![\w]|\.\d)/g, (m) => m[1]);
  return out;
}

/** The names a text quotes: in double or curly quotes, single quotes that aren't an apostrophe (holding any apostrophe, as in 'A list's rows'), or `*`/`_` emphasis. */
function namesQuoted(text: string): string[] {
  const out: string[] = [];
  for (const re of [/"([^"\n]+)"/g, /“([^”\n]+)”/g, /(?<!\w)'((?:[^'\n]|(?<=\w)'(?=\w))+?)'(?!\w)/g, /(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, /(?<!\w)_([^_\n]+)_(?!\w)/g])
    for (const m of text.matchAll(re)) out.push(m[1].trim());
  return out;
}

/** How many words a heading's text needs to count unquoted, or as the opening of a longer quotation. */
const NAME_WORDS = 3;

/** A text as names are sought in it: lower case, with a curly apostrophe written straight. */
function nameKey(text: string): string {
  return sectionKey(text).replace(/’/g, "'");
}

/**
 * The headings a text names bare (AFK-6487): a rule's whole text, `###` or
 * deeper, at word boundaries, where it runs to `NAME_WORDS` words or more,
 * longest first, so a heading inside a longer one's text isn't named twice. A
 * section, and a short rule, count only quoted: "Terms" or "Pages" is prose a
 * finding writes anyway. Only for a policy whose headings aren't numbered,
 * whose rules are cited by number.
 */
function headingsBare(text: string, headings: Heading[]): Heading[] {
  let rest = nameKey(text);
  const out: Heading[] = [];
  const named = headings
    .map((h) => ({ h, key: nameKey(h.text) }))
    .filter(({ h, key }) => h.level >= 3 && key.split(/\s+/).length >= NAME_WORDS)
    .sort((a, b) => b.key.length - a.key.length);
  for (const { h, key } of named) {
    for (let at = rest.indexOf(key); at >= 0; at = rest.indexOf(key, at + 1)) {
      const before = rest[at - 1] ?? " ";
      const after = rest[at + key.length] ?? " ";
      if (/\w/.test(before) || (/\w$/.test(key) && /\w/.test(after))) continue;
      rest = rest.slice(0, at) + " ".repeat(key.length) + rest.slice(at + key.length);
      if (!out.includes(h)) out.push(h);
    }
  }
  return out;
}

/** Whether `a` holds `b` among the headings beneath it. */
function holds(a: Heading, b: Heading, headings: Heading[]): boolean {
  return a.line < b.line && a.level < b.level && !headings.some((h) => h.line > a.line && h.line < b.line && h.level <= a.level);
}

/** Whether `text` names the policy by any of its titles, anywhere in it. */
function namesPolicy(text: string, titles: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return titles.some((t) => lower.includes(t.toLowerCase()));
}

/**
 * The decider for which headings a Verify finding's `rule` text cites of one
 * policy (AFK-3348), or null where the text doesn't name the policy by
 * `titles`, anywhere in it. A number counts where the policy's headings are
 * numbered (the Verification standard's), matched to a heading by its leading
 * number as `sectionOf` matches one, several to a text. A quoted name counts
 * through `sectionOf`'s match (AFK-3319): a heading's whole text, or its
 * opening words where they run to three words or more and only one heading's
 * text has them; or a numbered heading's text after its number. Headings below
 * the document's title only. A quoted name also counts where it opens with a
 * heading's whole text of three words or more and runs on into the rule's
 * words. In a policy whose headings aren't numbered, a rule's whole text
 * written bare counts as `headingsBare` reads it,
 * except one that holds another heading the text cites: in `A › B` or
 * `A, B`, only B. A number naming no heading is listed in
 * `unmatched` where its first part is one of the policy's sections.
 */
export function headingsCited(text: string, content: string, titles: readonly string[]): Citation | null {
  if (!namesPolicy(text, titles)) return null;
  const all = headingsOf(content);
  // A document's lone `#` heading is its title, not a heading a rule is cited by.
  const headings = all.filter((h) => h.level > 1 || all.filter((a) => a.level === 1).length > 1);
  const numbers = headings.map((h) => leadingNumber(sectionKey(h.text))).filter((n): n is string => n !== null);
  const numbered = numbers.length > 0;
  const sections = new Set(numbers.map((n) => n.split(".")[0]));
  const found = new Set<Heading>();
  const unmatched: string[] = [];
  if (numbered) {
    for (const n of numbersCited(text)) {
      const hits = headings.filter((h) => leadingNumber(sectionKey(h.text)) === n);
      if (hits.length) hits.forEach((h) => found.add(h));
      // Listed only under a section the policy has, so a version (`0.1.74`) is not a rule it lacks.
      else if (!unmatched.includes(n) && sections.has(n.split(".")[0])) unmatched.push(n);
    }
  }
  const lowerTitles = titles.map((t) => t.toLowerCase());
  for (const name of namesQuoted(text)) {
    const key = sectionKey(name);
    if (key === "" || lowerTitles.includes(key) || NUMBER_ASKED.test(key)) continue;
    const { matches, exact } = headingsNamed(headings, name);
    const one = matches.length > 0 && matches.every((h) => sectionKey(h.text) === sectionKey(matches[0].text));
    if (one && (exact || key.split(/\s+/).length >= 3)) {
      found.add(matches[0]);
      continue;
    }
    const afterNumber = headings.find((h) => sectionKey(h.text).replace(/^\d+(?:\.\d+)*\.?\s+/, "") === key);
    if (afterNumber) {
      found.add(afterNumber);
      continue;
    }
    // A quotation that runs on from a heading's whole text into its rule's words.
    const opening = headings
      .filter((h) => {
        const k = nameKey(h.text);
        return k.split(/\s+/).length >= NAME_WORDS && nameKey(name).startsWith(k) && !/^\w/.test(nameKey(name).slice(k.length));
      })
      .sort((a, b) => b.text.length - a.text.length)[0];
    if (opening) found.add(opening);
  }
  // A heading named bare counts unless it holds another the text cites, as `Patterns on every page › A rule` does.
  const bare = numbered ? [] : headingsBare(text, headings);
  for (const h of bare) if (![...found, ...bare].some((c) => c !== h && holds(h, c, headings))) found.add(h);
  return { headings: [...found].sort((a, b) => a.line - b.line), unmatched };
}
