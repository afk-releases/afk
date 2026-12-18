import { refPattern } from "./refs";

/**
 * The write check on an artefact (AFK-14482, the artefacts plan's Decided
 * 8): an artefact is written for readers outside afk, so every write of one
 * is refused while it holds anything of afk's that a reader can't follow,
 * or anything that wouldn't reach them:
 *
 * - a ref under any prefix afk mints (`refPattern` over the known prefixes);
 * - a `doc:`, `design:` or `event:` link;
 * - raw HTML, which a reader is never shown as markup;
 * - a markdown image, which would fetch an outside URL.
 *
 * It refuses rather than strips, since a sentence with its ref taken out
 * reads "as decided in ." afk's own words (Do, Verify, todo) are left to the
 * writing guidance: as words they are too common for a check to judge.
 *
 * Fenced code is read for refs and links, which reach a reader as text, but
 * not for HTML or images, which a fence shows as text; inline code likewise.
 */

/** One finding: where it is, as a person finds it, and what it is. */
export interface ArtefactFinding {
  /** "title", "description", or "line n" of the content. */
  where: string;
  what: string;
}

/** A `doc:` or `design:` link names a uuid, an `event:` one a number. */
const AFK_LINK = /(?<![\w-])((?:doc|design):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|event:\d+)/gi;

/**
 * An HTML tag, closing tag or comment. A `<https://…>` autolink or an
 * address in angle brackets never matches: a tag's name is followed by
 * space, `/>` or `>`, never by `//` or `@`.
 */
const HTML = /<!--|<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g;

/** A markdown image, inline or by reference. */
const IMAGE = /!\[[^\]]*\]\s?[([]/g;

/** A line opening or closing a fenced block: its marker. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** Whether a fence marker opens a block, outside one, or closes the open one: the same character, at least as long. */
function opensOrCloses(marker: string, open: string | null): boolean {
  if (open === null) return true;
  return marker[0] === open[0] && marker.length >= open.length;
}

/** Inline code spans taken out, so `<div>` in backticks reads as the text it is. */
function withoutCode(line: string): string {
  return line.replace(/(`+)[^`]*?\1/g, (m) => " ".repeat(m.length));
}

function refsIn(text: string, prefixes: readonly string[]): string[] {
  return [...text.matchAll(refPattern(prefixes))].map((m) => m[0].toUpperCase());
}

/** What one line of text holds that an artefact can't, `prose` false inside a fence. */
function lineFindings(text: string, prefixes: readonly string[], prose: boolean): string[] {
  const out = [
    ...refsIn(text, prefixes).map((r) => `${r}, a ref afk mints`),
    ...[...text.matchAll(AFK_LINK)].map((m) => `${m[1]}, a link into afk`),
  ];
  if (!prose) return out;
  const bare = withoutCode(text);
  for (const m of bare.matchAll(HTML)) out.push(`${m[0]}, raw HTML`);
  for (const m of bare.matchAll(IMAGE)) out.push(`${m[0]}…, a markdown image`);
  return out;
}

/**
 * Every finding in an artefact's title, description and content, each with
 * where it is. Empty where the artefact is clean.
 */
export function artefactFindings(
  fields: { title?: string; description?: string; content?: string },
  prefixes: readonly string[],
): ArtefactFinding[] {
  const out: ArtefactFinding[] = [];
  for (const key of ["title", "description"] as const) {
    const text = fields[key];
    if (text) for (const what of lineFindings(text, prefixes, true)) out.push({ where: key, what });
  }
  let fence: string | null = null;
  (fields.content ?? "").split("\n").forEach((line, i) => {
    const marker = FENCE.exec(line)?.[1];
    const inFence = fence !== null;
    if (marker && opensOrCloses(marker, fence)) fence = fence === null ? marker : null;
    for (const what of lineFindings(line, prefixes, !inFence && !marker)) out.push({ where: `line ${i + 1}`, what });
  });
  return out;
}

/** The refusal's words: every finding with where it is, and what to do. */
export function artefactRefusal(findings: ArtefactFinding[]): string {
  return (
    `an artefact is written for readers outside afk, and this one holds what they can't follow: ` +
    findings.map((f) => `${f.where}: ${f.what}`).join("; ") +
    `. Say what each one says in words of its own, leave raw HTML and images out, and write it again. Nothing was written.`
  );
}
