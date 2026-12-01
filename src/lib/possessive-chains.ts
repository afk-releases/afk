/**
 * Possessive chains (AFK-1712): "its Inbox row's subject", "the cell's Zot's
 * mirrors". A chain is a possessive — a word ending in 's, or its, their or
 * whose — followed within three words, on the same line and with no function
 * word or punctuation between, by another 's possessive. It is the one test
 * every check of the rule calls: `agent-prose.test.ts` on afk's own prompts,
 * the screen-text guard, and the count the read-back runs over what agents
 * wrote (`scripts/possessive-count.mts`).
 *
 * Beside them, things written as people (AFK-3588, AFK-3601's detector): a
 * todo that owns, a card that says, a wall that stands. Rule 3 of the base
 * voice asks for verbs of people only on people and the agents who act, and
 * "its" follows a thing written as an owner. The count is a heuristic, read
 * like for like before and after.
 *
 * Plural possessives ("nodes'") are not counted: a trailing apostrophe is
 * also how a single-quoted string ends, so every figure here runs low, the
 * same way AFK-1701's baseline did.
 */

/** Possessive pronouns that can head a chain. */
const POSSESSIVE_WORDS = new Set(["its", "their", "whose"]);

/** A word ending in 's that is a contraction, never a possessive. */
const CONTRACTIONS = new Set([
  "it's", "that's", "there's", "here's", "what's", "who's", "where's", "how's",
  "let's", "he's", "she's", "when's", "why's", "this's",
]);

/** Words that break a noun phrase: once one sits between two possessives, they are two phrases. */
const FUNCTION_WORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "at", "for", "with", "by", "from", "into", "onto",
  "over", "under", "about", "after", "before", "through", "and", "or", "but", "nor", "if",
  "than", "then", "so", "as", "is", "are", "was", "were", "be", "been", "being", "has", "have",
  "had", "does", "do", "did", "not", "no", "that", "this", "these", "those", "which", "who",
  "whom", "what", "where", "when", "while", "it", "he", "she", "they", "we", "you", "i",
  "can", "could", "will", "would", "may", "might", "must", "should", "shall", "until",
  "unless", "because", "since", "per", "via", "between", "against", "without", "within",
]);

/** Verbs of people: on anything but a person or an agent, a thing written as a person (AFK-3588). */
const PEOPLE_VERBS = new Set([
  "owns", "keeps", "holds", "knows", "decides", "owes", "wants", "hears", "earns", "meets", "asks",
  "says", "tells", "answers", "brings", "carries", "settles", "names", "waits", "lifts", "gives",
  "takes", "draws", "judges", "learns", "chooses", "agrees", "trusts", "remembers", "forgets",
  "promises", "expects", "sees", "speaks", "serves", "stands", "leaves", "joins", "wears",
  "belongs", "hands", "lives", "survives", "finds", "sits", "claims", "offers", "drops", "borrows",
]);

/** Of those, the ones that double as plural nouns ("the names"): a verb only where a determiner or pronoun follows. */
const NOUN_VERBS = new Set(["names", "answers", "claims", "offers", "hands", "drops", "lives", "draws", "waits"]);

/** What follows such a verb when it is one. */
const DETERMINERS = new Set([
  "the", "a", "an", "its", "each", "every", "which", "what", "who", "your", "their", "them", "it",
  "you", "one", "no", "any", "all", "that", "this", "on", "for", "until", "to",
]);

/** Who may own, keep, say and wait: people, and the agents who act. */
const PERSON_WORDS = new Set([
  "user", "person", "people", "agent", "session", "owner", "reviewer", "manager", "lead", "role",
  "admin", "someone", "nobody", "everyone", "author", "reader", "team", "explorer", "builder",
  "i", "he", "she", "they", "you", "we", "who", "whoever",
]);

/** Words before a verb that are never its subject. */
const NOT_A_SUBJECT = new Set([...FUNCTION_WORDS, ...POSSESSIVE_WORDS, "never", "already", "always", "also", "only", "still", "just", "now", "often", "ever"]);

/** Punctuation that ends a phrase, so nothing chains across it. */
const BREAK = /[,.;:!?()[\]{}<>"“”—–|=]+/;

/** One word stripped of markup around it, as a phrase holds it; apostrophes kept. */
export function bareWord(word: string): string {
  return word.replace(/’/g, "'").replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, "").replace(/^'+/, "");
}

/** The words of one phrase, stripped of markup around them; apostrophes kept. */
function phraseWords(phrase: string): string[] {
  return phrase.split(/\s+/).map(bareWord).filter(Boolean);
}

/** A word ending in 's, read as a possessive. */
function isApostropheS(word: string): boolean {
  const lower = word.toLowerCase();
  return /[a-z0-9]'s$/.test(lower) && !CONTRACTIONS.has(lower);
}

/** Any possessive: a word ending in 's, or its, their or whose. */
export function isPossessive(word: string): boolean {
  return isApostropheS(word) || POSSESSIVE_WORDS.has(word.toLowerCase());
}

export interface PossessiveChain {
  /** 1-based line within the text. */
  line: number;
  /** The words from the first possessive to the last. */
  chain: string;
}

/** The phrases of a text, each with its line: a line split at every punctuation break. */
function phrases(text: string): { line: number; words: string[] }[] {
  const out: { line: number; words: string[] }[] = [];
  text.split("\n").forEach((line, i) => {
    for (const phrase of line.split(BREAK)) out.push({ line: i + 1, words: phraseWords(phrase) });
  });
  return out;
}

/** Every possessive chain in a text, with the line it is on. */
export function possessiveChains(text: string): PossessiveChain[] {
  const found: PossessiveChain[] = [];
  for (const { line, words } of phrases(text)) {
    for (let i = 0; i < words.length; i++) {
      if (!isPossessive(words[i])) continue;
      for (let j = i + 1; j <= i + 3 && j < words.length; j++) {
        if (FUNCTION_WORDS.has(words[j].toLowerCase())) break;
        if (isApostropheS(words[j])) {
          found.push({ line, chain: words.slice(i, j + 1).join(" ") });
          break;
        }
      }
    }
  }
  return found;
}

export interface PossessiveCounts {
  words: number;
  possessives: number;
  chains: number;
  /** "its", wherever it stands. */
  its: number;
  /** A thing written as a person: a word not a person's, then a verb of people ("the card says"). */
  things: number;
  /** "it" then a verb of people ("it keeps"), counted apart. */
  itThings: number;
}

/** Whether the words at i and i + 1 are a subject and a verb of people, as `thingAt` reads them. */
function peopleVerbAt(words: string[], i: number): boolean {
  const verb = words[i + 1]?.toLowerCase();
  if (!verb || !PEOPLE_VERBS.has(verb)) return false;
  return !NOUN_VERBS.has(verb) || DETERMINERS.has(words[i + 2]?.toLowerCase() ?? "");
}

/** "thing" where the word at i is a thing written as a person, "it" where it is "it" so written. */
function thingAt(words: string[], i: number): "thing" | "it" | null {
  if (!peopleVerbAt(words, i)) return null;
  const low = words[i].toLowerCase();
  if (low === "it") return "it";
  if (low.length < 3 || PERSON_WORDS.has(low) || NOT_A_SUBJECT.has(low) || low.endsWith("ly")) return null;
  return "thing";
}

/** The raw counts the read-back divides by words: possessives, chains and "its". */
export function possessiveCounts(text: string): PossessiveCounts {
  let words = 0;
  let possessives = 0;
  let its = 0;
  let things = 0;
  let itThings = 0;
  for (const { words: ws } of phrases(text)) {
    words += ws.length;
    ws.forEach((w, i) => {
      if (isPossessive(w)) possessives++;
      if (w.toLowerCase() === "its") its++;
      const t = thingAt(ws, i);
      if (t === "thing") things++;
      else if (t === "it") itThings++;
    });
  }
  return { words, possessives, chains: possessiveChains(text).length, its, things, itThings };
}

/** A string as a SQL literal. */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const list = (words: Iterable<string>) => [...words].map(lit).join(", ");

/**
 * What agents wrote in a window, as the read-back counts it (AFK-1712,
 * AFK-1713): the titles and the bodies of todos an agent filed, the documents
 * a session created, and the questions sessions stored, each by the day it
 * was written. The window is ISO days or instants, `to` exclusive.
 */
function writtenSql(window: { from: string; to: string }): string {
  const within = (col: string) => `${col} >= ${lit(window.from)}::timestamptz AND ${col} < ${lit(window.to)}::timestamptz`;
  return `
    SELECT 'title' AS kind, created_at, title AS text FROM todos WHERE creator = 'agent' AND ${within("created_at")}
    UNION ALL SELECT 'body', created_at, coalesce(body, '') FROM todos WHERE creator = 'agent' AND ${within("created_at")}
    UNION ALL SELECT 'document', created_at, title || E'\\n' || content FROM documents WHERE creator_session_id IS NOT NULL AND ${within("created_at")}
    UNION ALL SELECT 'question', created_at, coalesce(header, '') || E'\\n' || question FROM deferred_questions WHERE session_id IS NOT NULL AND ${within("created_at")}`;
}

/**
 * `possessiveCounts` as one statement over what agents wrote in a window,
 * so only counts leave the store: a row per day and kind with words,
 * possessives, chains, "its", and things written as people ("it" apart). It splits and strips words exactly as
 * `phraseWords` does, from the same word lists, and finds a chain as
 * `possessiveChains` does — the first 's within three words, with no
 * function word before it, and a thing written as a person as `thingAt`
 * does, from the next two words of the phrase. `possessive-chains.test.ts` holds the two to the
 * same figures on PGlite. Run it with `scripts/possessive-count.mts`.
 */
export function possessiveCountsSql(window: { from: string; to: string }): string {
  return countsOverSql(writtenSql(window));
}

/** The counting half of `possessiveCountsSql`, over any select of (kind, created_at, text). */
export function countsOverSql(written: string): string {
  // BREAK as a Postgres bracket expression: "]" first, where it is literal.
  const brk = `'[],.;:!?(){}<>"“”—–|=[]+'`;
  return `
WITH written AS (${written}
), texts AS (
  SELECT row_number() OVER () AS t, kind, (created_at AT TIME ZONE 'UTC')::date AS day, text FROM written
), phrases AS (
  SELECT t, kind, day, l.n AS line, p.n AS phrase, p.phrase AS text
  FROM texts, regexp_split_to_table(texts.text, E'\\n') WITH ORDINALITY l(line, n),
       regexp_split_to_table(l.line, ${brk}) WITH ORDINALITY p(phrase, n)
), raw AS (
  SELECT t, kind, day, line, phrase, w.n AS n,
         regexp_replace(regexp_replace(replace(w.word, '’', ''''), '^[^A-Za-z0-9'']+|[^A-Za-z0-9'']+$', '', 'g'), '^''+', '') AS word
  FROM phrases, regexp_split_to_table(phrases.text, '\\s+') WITH ORDINALITY w(word, n)
), words AS (
  SELECT t, kind, day, line, phrase, word, lower(word) AS low,
         row_number() OVER (PARTITION BY t, line, phrase ORDER BY n) AS pos
  FROM raw WHERE word <> ''
), flagged AS (
  SELECT *,
         (low ~ '[a-z0-9]''s$' AND low NOT IN (${list(CONTRACTIONS)})) AS aps,
         low IN (${list(FUNCTION_WORDS)}) AS fn,
         lead(low, 1) OVER p AS next1,
         lead(low, 2) OVER p AS next2
  FROM words
  WINDOW p AS (PARTITION BY t, line, phrase ORDER BY pos)
), verbed AS (
  SELECT *,
         (next1 IN (${list(PEOPLE_VERBS)})
          AND (next1 NOT IN (${list(NOUN_VERBS)}) OR coalesce(next2, '') IN (${list(DETERMINERS)}))) AS people_verb
  FROM flagged
), ahead AS (
  SELECT kind, day, low, aps OR low IN (${list(POSSESSIVE_WORDS)}) AS possessive,
         people_verb AND low = 'it' AS it_thing,
         people_verb AND length(low) >= 3 AND low NOT IN (${list(PERSON_WORDS)}) AND low NOT IN (${list(NOT_A_SUBJECT)}) AND low NOT LIKE '%ly' AS thing,
         min(CASE WHEN aps THEN pos END) OVER w AS next_aps,
         min(CASE WHEN fn THEN pos END) OVER w AS next_fn
  FROM verbed
  WINDOW w AS (PARTITION BY t, line, phrase ORDER BY pos ROWS BETWEEN 1 FOLLOWING AND 3 FOLLOWING)
)
SELECT day::text AS day, kind,
       count(*)::int AS words,
       count(*) FILTER (WHERE possessive)::int AS possessives,
       count(*) FILTER (WHERE possessive AND next_aps IS NOT NULL AND (next_fn IS NULL OR next_fn > next_aps))::int AS chains,
       count(*) FILTER (WHERE low = 'its')::int AS its,
       count(*) FILTER (WHERE thing)::int AS things,
       count(*) FILTER (WHERE it_thing)::int AS it_things
FROM ahead GROUP BY day, kind ORDER BY day, kind`;
}
