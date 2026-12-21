import { readFile } from "node:fs/promises";
import path from "node:path";
import { DOC_LINK, exportedIdOf } from "./docs-export";
import { DOC_SPLIT_AT, headingsOf, sectionOf } from "./policies";
import { termRuns } from "./domain/search-terms";

/**
 * afk's own documents as the release carries them (AFK-14643): the copy of
 * the store's published set the lander keeps in `docs/store/`, which every
 * release builds from, so an installation without afk's product can read how
 * afk behaves. `read_afk_docs` serves it.
 *
 * Read from `process.cwd()`, as the starter texts are: the standalone build
 * carries the directory by an `outputFileTracingIncludes` glob
 * (`next.config.ts`), and each read says `turbopackIgnore`.
 *
 * The index is README.md alone, which the export writes in the store's own
 * order, its paths already relative ones: the export turned each `doc:` link
 * between published documents into a path (`exportDocs`), so no document
 * needs its store id to be found. A query reads the files one at a time,
 * never all at once, so it never queues the whole set on libuv's pool, and
 * keeps none of their text.
 */
export const AFK_DOCS_DIR = path.join(/*turbopackIgnore: true*/ process.cwd(), "docs", "store");

/** One document as the index lists it. */
export interface AfkDoc {
  /** Relative to `docs/store/`, as README.md links it. */
  path: string;
  title: string;
  /** README.md's heading above it; "" under General. */
  folder: string;
}

/**
 * How many hits a query gives: a query of common words matches most of the
 * set's 410 documents, and each hit carries a snippet, so an answer of every
 * hit would run to tens of thousands of words. 20 is `search_docs`'s own
 * figure for one owner, so the two read alike; `total` says how many matched.
 */
export const AFK_DOCS_HITS = 20;

/** A store id in any form: a document's, a design's, an asset's. Each resolves on Dev Squad's installation alone. */
const STORE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const DESIGN_LINK = /\[([^\]]*)\]\(design:[^)\s]*\)/g;

/** A document's text with no store id in it: a link to a document or a design becomes its words, and any other id `<id>`. */
export function withoutIds(text: string): string {
  return text
    .replace(DOC_LINK, (_, words: string) => words)
    .replace(DESIGN_LINK, (_, words: string) => words)
    .replace(STORE_ID, "<id>");
}

/** A file's text without the export's head line, which names the store's copy by its id. */
function body(text: string): string {
  if (exportedIdOf(text) === null) return text;
  return text.slice(text.indexOf("\n") + 1).replace(/^\n+/, "");
}

/** Where the release carries no `docs/store/`, as a build from before AFK-14643 or a tree without it. */
export class AfkDocsMissing extends Error {}

async function readIn(dir: string, rel: string): Promise<string> {
  try {
    return await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, rel), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AfkDocsMissing(`this release carries no ${rel === "README.md" ? "copy of afk's documents" : `document ${rel}`}: its build has no docs/store/${rel}`);
    }
    throw e;
  }
}

/** README.md's list: each `## folder` heading, and the `- [title](path)` lines under it. */
export function parseIndex(readme: string): AfkDoc[] {
  const out: AfkDoc[] = [];
  let folder: string | null = null;
  for (const line of readme.split("\n")) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      folder = heading[1].trim() === "General" ? "" : heading[1].trim();
      continue;
    }
    const item = /^- \[(.*)\]\(([^)\s]+\.md)\)$/.exec(line);
    if (item && folder !== null) out.push({ path: item[2], title: withoutIds(item[1]), folder });
  }
  return out;
}

const indexes = new Map<string, Promise<AfkDoc[]>>();

/** The index, read once a process and kept; a read that failed is tried again on the next call. */
export function afkDocsIndex(dir = AFK_DOCS_DIR): Promise<AfkDoc[]> {
  let index = indexes.get(dir);
  if (!index) {
    index = readIn(dir, "README.md").then(parseIndex);
    index.catch(() => indexes.delete(dir));
    indexes.set(dir, index);
  }
  return index;
}

/** One listed document, by its path, or why not: a path the index doesn't list is never joined to the directory. */
async function listed(dir: string, rel: string): Promise<AfkDoc> {
  const doc = (await afkDocsIndex(dir)).find((d) => d.path === rel);
  if (!doc) throw new Error(`"${rel}" is not one of afk's documents in this release: give a path exactly as the index lists it (read_afk_docs with no arguments)`);
  return doc;
}

/** One document's text as the tool gives it: no head line and no store id. */
export async function readAfkDoc(rel: string, dir = AFK_DOCS_DIR): Promise<{ doc: AfkDoc; text: string }> {
  const doc = await listed(dir, rel);
  return { doc, text: withoutIds(body(await readIn(dir, doc.path))) };
}

export type AfkDocRead =
  | { path: string; title: string; content: string }
  | { path: string; title: string; section: string; content: string }
  | { path: string; title: string; tooLong: true; headings: string[] };

/**
 * A document whole, or one section of it by heading as `read_doc` takes one
 * (`sectionOf`). A document past `DOC_SPLIT_AT` asked for whole gives its
 * headings instead, to ask for one, as a long policy is read by section.
 */
export async function readAfkDocPart(rel: string, section: string | undefined, dir = AFK_DOCS_DIR): Promise<AfkDocRead> {
  const { doc, text } = await readAfkDoc(rel, dir);
  const headings = () => headingsOf(text).map((h) => h.text);
  if (section === undefined) {
    return text.length > DOC_SPLIT_AT ? { path: doc.path, title: doc.title, tooLong: true, headings: headings() } : { path: doc.path, title: doc.title, content: text };
  }
  const found = sectionOf(text, section);
  if (found === null) throw new Error(`"${doc.title}" has no heading "${section}". The headings: ${headings().join(" · ") || "none"}`);
  if ("candidates" in found) {
    throw new Error(`"${doc.title}" has ${found.candidates.length} headings "${section}" could match: ${found.candidates.map((h) => h.text).join(" · ")}. Ask for one with more of the heading words.`);
  }
  return { path: doc.path, title: doc.title, section: found.heading.text, content: found.text };
}

/** Where a term first matches in a text, or -1: its runs as `termRuns` gives them, or its phrase where it has a non-ASCII letter or digit. Null for a term with no word in it. */
export function termMatcher(term: string): ((text: string) => { at: number; length: number } | null) | null {
  const runs = termRuns(term);
  if (runs) {
    const re = new RegExp(`(?<![A-Za-z0-9])${runs.join("[^A-Za-z0-9]+")}(?![A-Za-z0-9])`, "i");
    return (text) => {
      const m = re.exec(text);
      return m ? { at: m.index, length: m[0].length } : null;
    };
  }
  if (!/[\p{L}\p{N}]/u.test(term)) return null;
  const phrase = term.toLowerCase();
  return (text) => {
    const at = text.toLowerCase().indexOf(phrase);
    return at < 0 ? null : { at, length: term.length };
  };
}

/** About sixteen words around a match, the match in «», as `search_docs` gives a snippet. */
function snippet(text: string, at: number, length: number): string {
  const before = text.slice(Math.max(0, at - 300), at).match(/((?:\S+\s+){0,6}\S*)$/)?.[1] ?? "";
  const after = text.slice(at + length, at + length + 400).match(/^(\S*(?:\s+\S+){0,9})/)?.[1] ?? "";
  return `${before}«${text.slice(at, at + length)}»${after}`.replace(/\s+/g, " ").trim();
}

export interface AfkDocHit {
  path: string;
  title: string;
  folder: string;
  snippet: string;
}

/**
 * The documents whose title and text hold every term, in the index's order,
 * at most `AFK_DOCS_HITS` of them, and how many matched in all. Terms are
 * split on spaces and ANDed, as `search_docs` takes them.
 */
export async function searchAfkDocs(query: string, dir = AFK_DOCS_DIR): Promise<{ hits: AfkDocHit[]; total: number }> {
  const matchers = query.split(/\s+/).filter(Boolean).map(termMatcher).filter((m) => m !== null);
  if (matchers.length === 0) throw new Error(`the query "${query}" has no word to search for`);
  const hits: AfkDocHit[] = [];
  let total = 0;
  for (const doc of await afkDocsIndex(dir)) {
    // One at a time: each read is its own trip to the pool and back, so the thread is never held for the set.
    const text = `${doc.title}\n${withoutIds(body(await readIn(dir, doc.path)))}`;
    const first = matchers.map((m) => m(text));
    if (first.some((m) => m === null)) continue;
    total++;
    if (hits.length < AFK_DOCS_HITS) hits.push({ path: doc.path, title: doc.title, folder: doc.folder, snippet: snippet(text, first[0]!.at, first[0]!.length) });
  }
  return { hits, total };
}
