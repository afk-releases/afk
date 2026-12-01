/**
 * The document lint (AFK-1973, P6 of AFK-1883's plan): what keeps a tree's
 * documents sound once written. Pure, so the write-time warning and the
 * codebase pass's `lint_docs` read the same text the same way, and a test can
 * hold it against a hand count.
 *
 * Four things go wrong with a tree without anything saying so: a `doc:` link
 * to a document since deleted (markdown link targets are plain text), a
 * document grown past one read, a document with no description for the
 * listing to show, and a document that narrates its own history ("Since
 * AFK-n…", "Before AFK-n…") instead of saying what is true now.
 */

import { refPattern } from "./refs";
import { POLICY_TITLE_KEYS } from "./policy-titles";

/** A `doc:` link's target, wherever the link sits: a markdown link, or a bare `doc:<id>` in prose. */
const DOC_LINK = /\bdoc:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/** Every distinct document id the text links to, in the order first met. */
export function docLinkIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(DOC_LINK)) ids.add(m[1].toLowerCase());
  return [...ids];
}

/**
 * A phrase that dates the text by a ref rather than saying what holds:
 * "since AFK-3345", "before AFK-650's switch", "until AFK-4180 lands",
 * "as of AFK-12", "prior to AFK-9". A bare ref is a citation and isn't one.
 */
const NARRATION_HEAD = "\\b(?:since|before|until|as of|prior to)\\s+";

/** How many narration phrases make a document dense with them. */
export const NARRATION_DENSE_AT = 3;

/** The history phrases in a text, and every ref it carries, by the product's prefixes. */
export function historyCounts(text: string, prefixes: readonly string[]): { narration: number; refs: number } {
  const ref = refPattern(prefixes).source;
  const narration = text.match(new RegExp(NARRATION_HEAD + ref, "gi"))?.length ?? 0;
  const refs = text.match(refPattern(prefixes))?.length ?? 0;
  return { narration, refs };
}

/** An ADR, by its folder (`adr`, or a split ADR's `adr/0064`): its dated history is the record of its decision. */
export function isAdr(doc: { folder: string }): boolean {
  return /^adr(\/|$)/i.test(doc.folder);
}

/** A policy, by its title, whoever owns it: it states no size (AFK-3345), so the lint never reports one by size. */
export function isPolicyTitle(title: string): boolean {
  return POLICY_TITLE_KEYS.includes(title.toLowerCase());
}

export interface LintDoc {
  id: string;
  title: string;
  folder: string;
  description: string;
  content: string;
}

export interface DocLintReport {
  documents: number;
  brokenLinks: { id: string; title: string; folder: string; missing: string[] }[];
  overSize: { id: string; title: string; folder: string; characters: number }[];
  noDescription: { id: string; title: string; folder: string }[];
  narration: { id: string; title: string; folder: string; phrases: number; refs: number; adr: boolean }[];
}

/**
 * The lint over one tree. `exists` holds every id the tree's links name that
 * names a document at any altitude, so a link to a todo's attachment is sound.
 * Each list is ordered by how much there is to fix, most first.
 */
export function lintDocs(
  docs: readonly LintDoc[],
  exists: ReadonlySet<string>,
  opts: { splitAt: number; prefixes: readonly string[] },
): DocLintReport {
  const place = (d: LintDoc) => ({ id: d.id, title: d.title, folder: d.folder });
  const brokenLinks: DocLintReport["brokenLinks"] = [];
  const overSize: DocLintReport["overSize"] = [];
  const noDescription: DocLintReport["noDescription"] = [];
  const narration: DocLintReport["narration"] = [];
  for (const d of docs) {
    const missing = docLinkIds(d.content).filter((id) => !exists.has(id));
    if (missing.length) brokenLinks.push({ ...place(d), missing });
    if (!isPolicyTitle(d.title) && d.content.length > opts.splitAt) overSize.push({ ...place(d), characters: d.content.length });
    if (d.description === "") noDescription.push(place(d));
    const counts = historyCounts(d.content, opts.prefixes);
    if (counts.narration >= NARRATION_DENSE_AT) narration.push({ ...place(d), phrases: counts.narration, refs: counts.refs, adr: isAdr(d) });
  }
  brokenLinks.sort((a, b) => b.missing.length - a.missing.length);
  overSize.sort((a, b) => b.characters - a.characters);
  narration.sort((a, b) => b.phrases - a.phrases);
  return { documents: docs.length, brokenLinks, overSize, noDescription, narration };
}

/**
 * The write-time half (AFK-1973): a written document's `doc:` links to no
 * document, as a warning beside sizeWarning's. It warns rather than refuses,
 * since a link may be written ahead of the document it names.
 */
export function linkWarningFor(missing: readonly string[]): { linkWarning?: string } {
  if (missing.length === 0) return {};
  const ids = missing.map((id) => `doc:${id}`).join(", ");
  return {
    linkWarning: `This document links to ${missing.length === 1 ? "a document that doesn't exist" : `${missing.length} documents that don't exist`}: ${ids}. Point each link at the document it means (search_docs finds it), or take the link out.`,
  };
}
