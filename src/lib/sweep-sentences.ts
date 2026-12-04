import type { SweepDocRow } from "./store/sweep-reads";

/**
 * The documents' sentences that name what a landing or a `hub` delivery
 * changed (AFK-10938, `read_sweep`). Matching is by token, so a sentence
 * is read once whatever the number of items, and the work grows with the
 * documents and the items, never their product.
 */

export interface Sentence {
  doc: string;
  text: string;
  /** Its tokens: words, refs and paths, trailing punctuation dropped. */
  tokens: string[];
  hubTie: boolean;
}

/** Where one sentence ends and the next starts: after a stop, before a capital, a backtick, an emphasis or a bracket. */
const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z*`_(["])/;
const TOKEN = /[A-Za-z0-9_$][\w$.\-/]*/g;
/** A clause tying something to a `hub` delivery, as `doc-hub-ahead.ts`'s rubric words it. */
const HUB_TIE = /`hub`\s+deliver|\bhub\s+deliver/i;

/** The sentences of one line, as `sentencesOf` splits it. */
export const sentencesIn = (line: string): string[] => line.split(SENTENCE_END);

const tokensOf = (text: string) => (text.match(TOKEN) ?? []).map((t) => t.replace(/[.\-/]+$/, "")).filter(Boolean);

/** Each sentence of a document, a line at a time, as the store's documents keep one paragraph to a line. */
export function sentencesOf(doc: Pick<SweepDocRow, "id" | "content">): Sentence[] {
  return doc.content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap(sentencesIn)
    .map((text) => ({ doc: doc.id, text, tokens: tokensOf(text), hubTie: HUB_TIE.test(text) }))
    .filter((s) => s.tokens.length > 0);
}

/** What one item (a landing or a `hub` delivery) is matched on. */
export interface Needles {
  /** Whole tokens: refs and names. */
  words: Set<string>;
  /** Changed paths, matched by file name, or by a path the sentence gives that ends one. */
  paths: string[];
  /** Whether a sentence must tie something to a `hub` delivery. */
  hubTie: boolean;
}

export type Matched = { sentence: Sentence; names: string[] }[][];

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The items by each word and each changed file's name. */
interface Index {
  byWord: Map<string, number[]>;
  byBase: Map<string, { item: number; path: string }[]>;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function indexOf(items: Needles[]): Index {
  const index: Index = { byWord: new Map(), byBase: new Map() };
  items.forEach((n, item) => {
    for (const w of n.words) push(index.byWord, w, item);
    for (const path of n.paths) push(index.byBase, basename(path), { item, path });
  });
  return index;
}

/** The items one token names: by the word, and by a file's name, or a path the token gives that ends a changed path. */
function namedBy(index: Index, token: string): { item: number; name: string }[] {
  const given = token.replace(/^\.\//, "");
  const byPath = (index.byBase.get(basename(given)) ?? []).filter((p) => !given.includes("/") || p.path.endsWith(given));
  return [...(index.byWord.get(token) ?? []).map((item) => ({ item, name: token })), ...byPath.map((p) => ({ item: p.item, name: given }))];
}

/** Each item a sentence names, with what in it matched; a `hub` item only on a sentence that ties something to a `hub` delivery. */
function hitsOf(s: Sentence, items: Needles[], index: Index): Map<number, Set<string>> {
  const hits = new Map<number, Set<string>>();
  for (const { item, name } of s.tokens.flatMap((t) => namedBy(index, t))) {
    if (items[item].hubTie && !s.hubTie) continue;
    const names = hits.get(item) ?? new Set<string>();
    hits.set(item, names.add(name));
  }
  return hits;
}

/**
 * A matcher for these items: each call reads some sentences and adds, for
 * each item, those that name what it matches on, into `out`. Each token is
 * looked up, never each item tried against each sentence.
 */
export function sentenceMatcher(items: Needles[]): { out: Matched; read(sentences: Sentence[]): void } {
  const index = indexOf(items);
  const out: Matched = items.map(() => []);
  const read = (sentences: Sentence[]) => {
    for (const s of sentences) for (const [i, names] of hitsOf(s, items, index)) out[i].push({ sentence: s, names: [...names] });
  };
  return { out, read };
}

/** `sentenceMatcher` over sentences already split: what the tests drive. */
export function matchSentences(sentences: Sentence[], items: Needles[]): Matched {
  const m = sentenceMatcher(items);
  m.read(sentences);
  return m.out;
}

/** Give the thread back: between two documents, so the product's documents, which grow with the board, are read one at a time (rule 2.20). */
const yieldThread = () => new Promise<void>((resolve) => setImmediate(resolve));

/** `sentenceMatcher` over whole documents, a document a turn of the thread. */
export async function matchDocs(docs: Pick<SweepDocRow, "id" | "content">[], items: Needles[]): Promise<Matched> {
  const m = sentenceMatcher(items);
  for (const d of docs) {
    m.read(sentencesOf(d));
    await yieldThread();
  }
  return m.out;
}
