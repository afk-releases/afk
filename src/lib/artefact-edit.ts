import { lineRuns, linesOf } from "./doc-delta";
import { diffParts } from "./doc-diff";
import { markdownStorage } from "./connections/confluence-markdown";
import { storageMarkdown } from "./connections/confluence-storage";
import { reviewFences } from "./artefact-review";

/**
 * An edit someone made in Confluence, brought back to its artefact
 * (AFK-14492). afk reads the page back as markdown, through the same reader
 * `read_wiki_page` uses, and sets it beside the version afk published as
 * Confluence was sent it: that version through the converter and back
 * (`asSent`), so the two differ only by the person's edit. Taking it in
 * merges line by line, in that same form, the person's edit against the
 * published version with the published version against the newest, and
 * each diagram gets afk's own mermaid source back.
 */

/** The most of a page's body afk reads back, as Confluence's JSON gives it: past it, the edit is read with no body. */
export const PAGE_READ_MAX = 2 * 1024 * 1024;

/** An artefact's markdown as Confluence holds it once afk publishes it, read back. */
export function asSent(markdown: string): string {
  return storageMarkdown(markdownStorage(markdown));
}

/** The edit as History draws one version against another: the published version as sent, against the page. */
export function editParts(published: string, page: string) {
  return diffParts(asSent(published), page);
}

/** One side's change to the base: base lines `[start, end)` become `lines`. */
interface Change {
  start: number;
  end: number;
  lines: string[];
  side: "page" | "newest";
}

function changesOf(base: string, other: string, side: Change["side"]): Change[] {
  const out: Change[] = [];
  let at = 0;
  for (const run of lineRuns(base, other)) {
    if (run.kind === "same") {
      at += run.lines.length;
      continue;
    }
    out.push({ start: at, end: at + run.removed.length, lines: run.added, side });
    at += run.removed.length;
  }
  return out;
}

/** Whether two changes meet: they share a base line, or both insert at the same place, or one inserts where the other starts. */
function meet(a: Change, b: Change): boolean {
  if (a.start < b.end && b.start < a.end) return true;
  return a.start === b.start;
}

/** The base lines `[start, end)` as one side's changes within them leave them. */
function sideOf(base: string[], start: number, end: number, changes: Change[]): string[] {
  const out: string[] = [];
  let at = start;
  for (const c of changes) {
    out.push(...base.slice(at, c.start), ...c.lines);
    at = c.end;
  }
  out.push(...base.slice(at, end));
  return out;
}

/** A clash's words: the published version's lines both changed, numbered from 1, with the first of them. */
function clashWords(base: string[], start: number, end: number): string {
  const first = (base[start] ?? "").trim();
  const quoted = first.length > 80 ? `${first.slice(0, 79)}…` : first;
  const lines = end - start <= 1 ? `line ${start + 1}` : `lines ${start + 1} to ${end}`;
  return quoted ? `${lines} ("${quoted}")` : lines;
}

/**
 * The three-way merge of `page` and `newest` over `base`, line by line:
 * each change of one side alone is taken, a change both made alike is taken
 * once, and where both changed the same lines differently it clashes,
 * naming those lines of the base.
 */
export function merge3(base: string, page: string, newest: string): { text: string } | { clashes: string[] } {
  const lines = linesOf(base);
  const all = [...changesOf(base, page, "page"), ...changesOf(base, newest, "newest")].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  const clashes: string[] = [];
  let at = 0;
  for (let i = 0; i < all.length; ) {
    const group = [all[i]];
    let end = all[i].end;
    let j = i + 1;
    while (j < all.length && group.some((c) => meet(c, all[j]))) {
      group.push(all[j]);
      end = Math.max(end, all[j].end);
      j++;
    }
    const start = group[0].start;
    out.push(...lines.slice(at, start));
    const ofPage = group.filter((c) => c.side === "page");
    const ofNewest = group.filter((c) => c.side === "newest");
    const pageSide = sideOf(lines, start, end, ofPage);
    const newestSide = sideOf(lines, start, end, ofNewest);
    if (ofPage.length === 0) out.push(...newestSide);
    else if (ofNewest.length === 0 || pageSide.join("") === newestSide.join("")) out.push(...pageSide);
    else clashes.push(clashWords(lines, start, end));
    at = end;
    i = j;
  }
  out.push(...lines.slice(at));
  return clashes.length > 0 ? { clashes } : { text: out.join("") };
}

/** Each diagram's placeholder line, `[image: <hash>.png]`, as afk's own mermaid fence again, from the versions that hold it. */
export function withDiagrams(text: string, from: string[]): string {
  const fences = new Map<string, string>();
  for (const md of from) for (const f of reviewFences(md)) fences.set(`${f.hash}.png`, f.source);
  return linesOf(text)
    .map((line) => {
      const name = /^\[image: ([0-9a-f]{64}\.png)\]$/.exec(line.trim())?.[1];
      const source = name ? fences.get(name) : undefined;
      if (source === undefined) return line;
      return `\`\`\`mermaid\n${source}\n\`\`\`${line.endsWith("\n") ? "\n" : ""}`;
    })
    .join("");
}

/**
 * The next version's text with the edit taken in: the page read back
 * merged with the newest version, both over the published one as sent,
 * then afk's diagrams put back. Refused where both changed the same lines,
 * naming them.
 */
export function takeIn(published: string, page: string, newest: string): { text: string } | { clashes: string[] } {
  const merged = merge3(ended(asSent(published)), ended(page), ended(asSent(newest)));
  if ("clashes" in merged) return merged;
  return { text: withDiagrams(merged.text, [newest, published]).trimEnd() + "\n" };
}

/** A text ending in a newline, so its last line compares as every other does. */
const ended = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);
