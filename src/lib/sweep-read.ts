import type { SweepClosedRow, SweepDocRow, SweepLandingRow, SweepLiftRow } from "./store/sweep-reads";
import { matchDocs, type Matched, type Needles } from "./sweep-sentences";

/* ---------------------------------------------------------------------------
 * What a sweep works through, in one read (AFK-10938, the cost plan's part
 * 2): for a product and a bound, each landing with its changed paths and
 * the document sentences that name its ref, a changed file or a name its
 * diff adds or removes; each `hub` delivery with the refs it carries and
 * the sentences that tie something to a `hub` delivery and name one of
 * them; each todo closed; each delivery that lifted a live check's wait.
 *
 * It finds and lists, and edits nothing: a clause's wording varies, and only
 * the gate's model reads it (`doc-hub-ahead.ts`). The names are
 * `sweep-names.ts`'s, the sentences `sweep-sentences.ts`'s; this builds
 * the answer from them, bounded.
 * ------------------------------------------------------------------------- */

/** The target whose deliveries the documents' "`hub` delivery" clauses name. */
export const HUB_TARGET = "hub";

/**
 * The most characters one answer holds, as JSON. Claude Code holds an MCP
 * tool's answer to 25,000 tokens (`MAX_MCP_OUTPUT_TOKENS`' default), about
 * 100,000 characters at four a token, and writes the rest to a file the
 * session must read again (`output-tail.ts`). 80,000 leaves a fifth of it
 * for JSON's denser tokens. Past it the answer stops at a whole moment,
 * says so, and the mark records where it stopped, so the next call reads on.
 */
export const ANSWER_CHARS = 80_000;

/**
 * The most sentences one landing or delivery lists, so one change naming a
 * file every document mentions can't take the whole answer: at the tree's
 * median sentence of 77 characters and its 99th percentile of 472 (below),
 * 40 is about 3,000 to 19,000 characters, at most a quarter of
 * `ANSWER_CHARS`. Past it the item says how many more, and a call naming
 * its `ref` lists them whole.
 */
export const SENTENCES_PER_ITEM = 40;

/**
 * The most characters of one sentence the answer quotes, enough to find it
 * in its document: of the 49,383 sentences in afk's exported tree at main
 * 9a77b57 (27 Nov 2026), half ran to 77 characters, 99% to 472 and 99.9%
 * to 746. A longer one, most often a table's row, is cut with `…`.
 */
export const SENTENCE_CHARS = 750;

export interface SweepSentence {
  /** The document's id: `documents` gives its title and version. */
  doc: string;
  text: string;
  /** What in it matched: the ref, a file name or path, or a name. */
  names: string[];
}

export interface SweepLanding {
  ref: string;
  repo: string;
  landedSha: string;
  landedAt: string;
  paths: string[];
  /** The names its diff adds or removes, or why they went unread. */
  names: string[] | { unread: string };
  sentences: SweepSentence[];
  sentencesMore?: number;
}

export interface SweepHubDelivery {
  id: string;
  deliveredAt: string;
  repo: string;
  sha: string;
  /** The refs it carries since the `hub` delivery before it; null where that can't be read. */
  refs: string[] | null;
  sentences: SweepSentence[];
  sentencesMore?: number;
}

export interface SweepLift {
  deliveryId: string;
  target: string;
  version: string;
  deliveredAt: string;
  /** Each check it lifted, and which wait it held: `parked`, a Do's own, which revives it, or `todo`, a wait a todo nobody is on holds (AFK-11460). */
  checks: { ref: string; title: string; wait: "parked" | "todo"; at: string }[];
}

export interface SweepAnswer {
  product: string;
  /** The bound, exclusive: what was read is after it. */
  from: string;
  /** What was read to, inclusive. */
  to: string;
  /** What became of the product's mark. */
  mark: string;
  documents: Record<string, { title: string; version: number }>;
  landings: SweepLanding[];
  hubDeliveries: SweepHubDelivery[];
  closed: SweepClosedRow[];
  lifts: SweepLift[];
  /** Said wherever the answer holds less than the window: why, and how to read the rest. */
  cut?: string;
  /** Said where the bound reaches back past what the `hub` deliveries are read from. */
  hubFrom?: string;
}

/* ---- the answer ---- */

export interface SweepWorld {
  product: string;
  from: string;
  to: string;
  landings: (SweepLandingRow & { names: string[] | { unread: string } })[];
  hub: { id: string; deliveredAt: string; repo: string; sha: string; refs: string[] | null }[];
  /** When the `hub` deliveries are read from; said where `from` is before it. */
  hubFrom: string;
  closed: SweepClosedRow[];
  lifts: SweepLiftRow[];
  docs: SweepDocRow[];
  /** Only the landings and `hub` deliveries carrying this ref, every sentence listed: a call reading one item whole. */
  ref?: string | null;
}

type Entry =
  | { at: string; kind: "landing"; value: SweepLanding }
  | { at: string; kind: "hub"; value: SweepHubDelivery }
  | { at: string; kind: "closed"; value: SweepClosedRow }
  | { at: string; kind: "lift"; value: SweepLift };

const cutText = (s: string) => (s.length > SENTENCE_CHARS ? `${s.slice(0, SENTENCE_CHARS - 1)}…` : s);
const bound = ANSWER_CHARS.toLocaleString("en-GB");

/** What each landing and `hub` delivery is matched on: with `one`, a `hub` delivery on that ref alone. */
function needlesOf(landings: SweepWorld["landings"], hub: SweepWorld["hub"], one: string | null): Needles[] {
  return [
    ...landings.map((l) => ({ words: new Set([l.ref, ...(Array.isArray(l.names) ? l.names : [])]), paths: l.paths, hubTie: false })),
    ...hub.map((d) => ({ words: new Set(one ? [one] : (d.refs ?? [])), paths: [], hubTie: true })),
  ];
}

/** One item's sentences, at most `most`, and how many more where it holds more. */
function listed(matched: Matched[number], most: number): Pick<SweepLanding, "sentences" | "sentencesMore"> {
  const sentences = matched.slice(0, most).map(({ sentence, names }) => ({ doc: sentence.doc, text: cutText(sentence.text), names }));
  return matched.length > sentences.length ? { sentences, sentencesMore: matched.length - sentences.length } : { sentences };
}

/** The lifts, one entry for each delivery, with every check it lifted. */
function liftsByDelivery(lifts: SweepLiftRow[]): SweepLift[] {
  const by = new Map<string, SweepLift>();
  for (const l of lifts) {
    const lift = by.get(l.deliveryId) ?? { deliveryId: l.deliveryId, target: l.target, version: l.deliveryVersion, deliveredAt: l.deliveredAt, checks: [] };
    lift.checks.push({ ref: l.ref, title: l.title, wait: l.wait, at: l.at });
    by.set(l.deliveryId, lift);
  }
  return [...by.values()];
}

/** Every entry the read found, oldest first, grouped into moments: every entry at the same time goes in together, so the mark never splits one. */
function momentsOf(entries: Entry[]): Entry[][] {
  const moments: Entry[][] = [];
  for (const e of [...entries].sort((a, b) => a.at.localeCompare(b.at))) {
    const last = moments.at(-1);
    if (last?.[0].at === e.at) last.push(e);
    else moments.push([e]);
  }
  return moments;
}

const LISTS = { landing: "landings", hub: "hubDeliveries", closed: "closed", lift: "lifts" } as const;

const docsOf = (moment: Entry[]) => moment.flatMap((e) => ("sentences" in e.value ? e.value.sentences.map((s) => s.doc) : []));

/** Fill `answer` a moment at a time up to `ANSWER_CHARS`; where it stops short, `to` is the last moment it holds, and `cut` says so. */
function fill(answer: SweepAnswer, moments: Entry[][], titles: Map<string, { title: string; version: number }>): void {
  let size = JSON.stringify(answer).length + 400;
  let held = 0;
  const total = moments.reduce((n, m) => n + m.length, 0);
  for (const [n, moment] of moments.entries()) {
    const fresh = [...new Set(docsOf(moment))].filter((d) => !(d in answer.documents));
    const cost = JSON.stringify(moment.map((e) => e.value)).length + JSON.stringify(fresh.map((d) => [d, titles.get(d)])).length;
    if (n > 0 && size + cost > ANSWER_CHARS) {
      answer.to = moments[n - 1][0].at;
      answer.cut = `This answer holds ${held} of the ${total} landings, deliveries, closings and lifts after ${answer.from}, up to ${answer.to}, its ${bound}-character bound; call read_sweep again with since ${answer.to} for the rest.`;
      return;
    }
    if (size + cost > ANSWER_CHARS) answer.cut = `Its first moment alone, ${moment[0].at}, runs past the ${bound}-character bound, and is listed whole; call read_sweep with a ref for one landing's sentences.`;
    size += cost;
    held += moment.length;
    for (const d of fresh) answer.documents[d] = titles.get(d)!;
    for (const e of moment) (answer[LISTS[e.kind]] as Entry["value"][]).push(e.value);
  }
}

/** The read's entries: with a ref, its landings and the `hub` deliveries carrying it alone. */
async function entriesOf(w: SweepWorld): Promise<Entry[]> {
  const one = w.ref ?? null;
  const landings = one ? w.landings.filter((l) => l.ref === one) : w.landings;
  const hub = one ? w.hub.filter((d) => d.refs?.includes(one)) : w.hub;
  const matched = await matchDocs(w.docs, needlesOf(landings, hub, one));
  const most = one ? Infinity : SENTENCES_PER_ITEM;
  return [
    ...landings.map((l, i): Entry => ({ at: l.landedAt, kind: "landing", value: { ref: l.ref, repo: l.repoName, landedSha: l.landedSha, landedAt: l.landedAt, paths: l.paths, names: l.names, ...listed(matched[i], most) } })),
    ...hub.map((d, i): Entry => ({ at: d.deliveredAt, kind: "hub", value: { ...d, ...listed(matched[landings.length + i], most) } })),
    ...(one ? [] : w.closed).map((c): Entry => ({ at: c.closedAt, kind: "closed", value: c })),
    // A delivery's lifts are placed at the first check it lifted, with every check after it, so a cut never drops one past the mark: a later read lists a later one again.
    ...liftsByDelivery(one ? [] : w.lifts).map((l): Entry => ({ at: l.checks[0].at, kind: "lift", value: l })),
  ];
}

/**
 * The answer, oldest first and whole moments at a time, up to
 * `ANSWER_CHARS`: where it stops short, `to` is the last moment it holds,
 * and `cut` says so. `mark` is left for the caller to say.
 */
export async function sweepAnswer(w: SweepWorld): Promise<SweepAnswer> {
  const answer: SweepAnswer = { product: w.product, from: w.from, to: w.to, mark: "", documents: {}, landings: [], hubDeliveries: [], closed: [], lifts: [] };
  fill(answer, momentsOf(await entriesOf(w)), new Map(w.docs.map((d) => [d.id, { title: d.title, version: d.version }])));
  if (w.from < w.hubFrom) answer.hubFrom = `The \`hub\` deliveries are read from ${w.hubFrom}, as Releases by version reads them; any before it is not listed.`;
  return answer;
}
