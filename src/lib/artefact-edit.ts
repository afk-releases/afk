import { lineRuns, linesOf } from "./doc-delta";
import { diffParts } from "./doc-diff";
import { markdownStorage, markdownTree } from "./connections/confluence-markdown";
import { storageMarkdown } from "./connections/confluence-storage";
import { reviewFences } from "./artefact-review";

/**
 * An edit someone made in Confluence, brought back to its artefact
 * (AFK-14492). afk reads the page back as markdown, through the same reader
 * `read_wiki_page` uses, and sets it beside the version afk published as
 * Confluence was sent it: that version through the converter and back
 * (`asSent`), so the two differ only by the person's edit. Taking it in
 * merges line by line, in that same form, the person's edit against the
 * published version with the published version against the newest; each
 * block of the newest that came through unchanged gets its own source back
 * (AFK-14651), and each diagram elsewhere its mermaid source.
 */

/** The most of a page's body afk reads back, as Confluence's JSON gives it: past it, the edit is read with no body. */
export const PAGE_READ_MAX = 2 * 1024 * 1024;

/** An artefact's markdown as Confluence holds it once afk publishes it, read back. */
export function asSent(markdown: string): string {
  return storageMarkdown(markdownStorage(markdown));
}

/** Confluence's editor's name for an image whose file it couldn't find when it first read the page. */
const LOST = "[image: UNKNOWN_ATTACHMENT]";

/** A diagram's line as afk sends it, `[image: <hash>.png]`. */
const DIAGRAM = /^\[image: [0-9a-f]{64}\.png\]$/;

/**
 * The page read back with each diagram Confluence's editor lost named again
 * (AFK-14755): a `[image: UNKNOWN_ATTACHMENT]` line where the published
 * version as sent had a diagram, in the same change of the line diff, is
 * read as that diagram, in order, so the loss is never part of the edit.
 */
export function pageAsRead(published: string, page: string): string {
  const out: string[] = [];
  for (const run of lineRuns(asSent(published), page)) {
    if (run.kind === "same") {
      out.push(...run.lines);
      continue;
    }
    const diagrams = run.removed.filter((line) => DIAGRAM.test(line.trim()));
    let k = 0;
    for (const line of run.added) {
      if (line.trim() !== LOST || k >= diagrams.length) out.push(line);
      else out.push(diagrams[k++].trimEnd() + (line.endsWith("\n") ? "\n" : ""));
    }
  }
  return out.join("");
}

/** The edit as History draws one version against another: the published version as sent, against the page as read. */
export function editParts(published: string, page: string) {
  return diffParts(asSent(published), pageAsRead(published, page));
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

/** One top-level block of the newest version: its source with the gap after it, and the lines it comes back as once sent. */
interface Block {
  source: string;
  sent: string[];
}

/** The newest version's top-level blocks, each sent alone, as `markdownTree` places them. */
function blocksOf(newest: string): Block[] {
  const nodes = markdownTree(newest).children;
  return nodes.map((node, i) => {
    const start = node.position!.start.offset!;
    const next = nodes[i + 1]?.position!.start.offset;
    const sent = asSent(newest.slice(start, node.position!.end.offset!));
    return { source: ended(newest.slice(start, next)), sent: linesOf(`${sent}\n${next === undefined ? "" : "\n"}`) };
  });
}

/** Where each block's lines sit in the newest as sent, searched in order from the block before's: a block not found has none. */
function placesOf(blocks: Block[], sent: string[]): (number | undefined)[] {
  let from = 0;
  return blocks.map((b) => {
    for (let at = from; at + b.sent.length <= sent.length; at++) {
      if (b.sent.every((line, k) => sent[at + k] === line)) {
        from = at + b.sent.length;
        return at;
      }
    }
    return undefined;
  });
}

/** For each line of `from`, the line of `to` it is kept as, where the line diff keeps it. */
function keptAt(from: string, to: string): (number | undefined)[] {
  const out: (number | undefined)[] = [];
  let at = 0;
  for (const run of lineRuns(from, to)) {
    if (run.kind === "same") out.push(...run.lines.map(() => at++));
    else {
      out.push(...run.removed.map(() => undefined));
      at += run.added.length;
    }
  }
  return out;
}

/** Each block whose sent lines all came through the merge unchanged and together: the merged lines it covers, and its source. */
function keptBlocks(merged: string, newest: string): { start: number; end: number; source: string }[] {
  const sent = ended(asSent(newest));
  const blocks = blocksOf(newest);
  const places = placesOf(blocks, linesOf(sent));
  const kept = keptAt(sent, merged);
  return blocks.flatMap((b, i) => {
    const place = places[i];
    if (place === undefined) return [];
    const start = kept[place];
    if (start === undefined || !b.sent.every((_, k) => kept[place + k] === start + k)) return [];
    return [{ start, end: start + b.sent.length, source: b.source }];
  });
}

/** The merged text with each kept block as the newest version wrote it, and diagrams put back in what is left. */
function withSource(merged: string, newest: string, published: string): string {
  const lines = linesOf(merged);
  const rest = (start: number, end: number) => withDiagrams(lines.slice(start, end).join(""), [newest, published]);
  let out = "";
  let at = 0;
  for (const b of keptBlocks(merged, newest)) {
    out += rest(at, b.start) + b.source;
    at = b.end;
  }
  return out + rest(at, lines.length);
}

/**
 * The next version's text with the edit taken in: the page read back
 * merged with the newest version, both over the published one as sent,
 * with the newest version's own source wherever the merge left a block of
 * it alone. Where that source would reach Confluence other than the plain
 * merge does, the plain merge is taken. Refused where both changed the
 * same lines, naming them.
 */
export function takeIn(published: string, page: string, newest: string): { text: string } | { clashes: string[] } {
  const merged = merge3(ended(asSent(published)), ended(pageAsRead(published, page)), ended(asSent(newest)));
  if ("clashes" in merged) return merged;
  const plain = withDiagrams(merged.text, [newest, published]).trimEnd() + "\n";
  const sourced = withSource(merged.text, newest, published).trimEnd() + "\n";
  return { text: asSent(sourced) === asSent(plain) ? sourced : plain };
}

/** A text ending in a newline, so its last line compares as every other does. */
const ended = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);
