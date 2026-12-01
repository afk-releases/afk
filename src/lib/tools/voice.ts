import { bareWord, possessiveChains } from "../possessive-chains";

/*
 * The voice warning (AFK-6489, epic AFK-1381): a tool that writes text a
 * person reads answers with the possessive chains the call added, each in the
 * words around it, and one line on how to rewrite them. `CHAIN_RULE` alone,
 * read once at the top of a long briefing, didn't cut chains (AFK-1713's
 * read-back); this reaches the moment of writing, as `retitle` does for a
 * title's length (AFK-5950). The call always succeeds: a regex misfires on
 * quoted text, and a miss costs only a clumsy sentence. No count is said,
 * since a number stated to an agent becomes a target. The field is named for
 * the voice, not for chains, so AFK-3589 can add things written as people.
 *
 * Beside the chains, the word "card" for an item in a person's Inbox
 * (AFK-7231, rule 5 of the voice): "card" is afk's own word, and Laurence
 * read "your card" as a bank card. The Inbox names each item by a label, so
 * the warning names the labels. An Activity card, a Settings card and the
 * Kick-off card keep the word: a card is left alone where the word before it
 * is a name (a capital that is no determiner) or its sentence names the page.
 */

/** Where the chains go, as one line naming the tool that rewrites them. */
export type VoiceRewrite = "todo" | "doc" | "epic" | "title" | "question" | "unstored" | "amendment" | "ask" | "trust" | "proposal" | "journey" | "acceptance" | "slide" | "gone" | "command";

/** How the rewrite is asked for, quoting the chain it names as `CHAIN_RULE` does; exported for the prose guard, which leaves the quote alone. */
export const SAY_IN_WORDS =
  'saying each relation in words: "the mirrors on the cell\'s Zot", not "the cell\'s Zot\'s mirrors". Restructure the sentence rather than trade the chain for a chain of "of"s.';

/** A batch handed back before it is stored (AFK-10442): nothing reached anyone, so a reword costs only one more check. */
const UNSTORED = "Nothing of this batch is stored yet, so reword each before you send the batch again";
const CHECKED_AGAIN = "The changed batch is checked once more, and only once it is stored does a refill repeat it word for word.";

export const VOICE_REWRITES: Record<VoiceRewrite, string> = {
  todo: `Each of these is a possessive chain. Rewrite each with edit_todo (a title with update_todo), ${SAY_IN_WORDS}`,
  doc: `Each of these is a possessive chain. Rewrite each with edit_doc (a title with update_doc), ${SAY_IN_WORDS}`,
  epic: `Each of these is a possessive chain. Rewrite each with update_epic, ${SAY_IN_WORDS}`,
  title: `Each of these is a possessive chain. Rewrite it with set_title, ${SAY_IN_WORDS}`,
  question: `Each of these is a possessive chain. Don't reword this batch: a refill repeats it word for word, which is how its answers reach you. Write the next question without one, ${SAY_IN_WORDS}`,
  unstored: `Each of these is a possessive chain. ${UNSTORED}, ${SAY_IN_WORDS} ${CHECKED_AGAIN}`,
  amendment: `Each of these is a possessive chain. Redraw the amendment with draft_amendment, ${SAY_IN_WORDS}`,
  ask: `Each of these is a possessive chain. Rewrite each with edit_todo (a title with update_todo, a step with show_ask_working), ${SAY_IN_WORDS}`,
  trust: `Each of these is a possessive chain. Rewrite each with edit_todo (a title with update_todo, the amendment with draft_amendment), ${SAY_IN_WORDS}`,
  proposal: `Each of these is a possessive chain. A reply stays as sent, so write the next one without; a title, line, point or what-changed line changes with the proposal's next version. Either way, ${SAY_IN_WORDS}`,
  journey: `Each of these is a possessive chain. Rewrite each with update_journey, ${SAY_IN_WORDS}`,
  slide: `Each of these is a possessive chain. Rewrite each with edit_slide, ${SAY_IN_WORDS}`,
  acceptance: `Each of these is a possessive chain. Rewrite the criteria with set_acceptance, ${SAY_IN_WORDS}`,
  gone: `Each of these is a possessive chain. This text has left afk for another team's tracker and can't be taken back, so don't send it again: write the next one without, ${SAY_IN_WORDS}`,
  command: `Each of these is a possessive chain. A command stays as handed over, so write the next one without, ${SAY_IN_WORDS}`,
};

const BY_LABEL =
  'Each of these calls an item for a person a card, which a person reads as a bank card. Name it by the label the Inbox shows: a Question, a Command, an Amendment, an Ask, a Delivery, a Still, a Journey, a First draft or a Loose end, or say it waits in their Inbox. An Activity card or a Settings card keeps the word.';

/** Where the word "card" goes, by the same tool as the chains. */
export const CARD_REWRITES: Record<VoiceRewrite, string> = {
  todo: `${BY_LABEL} Rewrite each with edit_todo (a title with update_todo).`,
  doc: `${BY_LABEL} Rewrite each with edit_doc (a title with update_doc).`,
  epic: `${BY_LABEL} Rewrite each with update_epic.`,
  title: `${BY_LABEL} Rewrite it with set_title.`,
  question: `${BY_LABEL} Don't reword this batch: a refill repeats it word for word, which is how its answers reach you. Write the next question without the word.`,
  unstored: `${BY_LABEL} ${UNSTORED}. ${CHECKED_AGAIN}`,
  amendment: `${BY_LABEL} Redraw the amendment with draft_amendment.`,
  ask: `${BY_LABEL} Rewrite each with edit_todo (a title with update_todo, a step with show_ask_working).`,
  trust: `${BY_LABEL} Rewrite each with edit_todo (a title with update_todo, the amendment with draft_amendment).`,
  proposal: `${BY_LABEL} A reply stays as sent, so write the next one without the word; a title, line, point or what-changed line changes with the proposal's next version.`,
  journey: `${BY_LABEL} Rewrite each with update_journey.`,
  slide: `${BY_LABEL} Rewrite each with edit_slide.`,
  acceptance: `${BY_LABEL} Rewrite the criteria with set_acceptance.`,
  gone: `${BY_LABEL} This text has left afk for another team's tracker and can't be taken back, so write the next one without the word.`,
  command: `${BY_LABEL} A command stays as handed over, so write the next one without the word.`,
};

/*
 * A backslash typed before a quote (AFK-8105): a session that escapes a quote
 * as if writing JSON stores the backslash too, since the text tools store
 * text as typed. Markdown hides it, so the slip shows only to a reader of the
 * source, and to the next old_string that quotes the passage. Each line says
 * how to take one out with the tool that rewrites the text, and the kinds
 * whose text stays as sent say to write the next one without.
 */
const BACKSLASHED = "Each of these has a backslash typed before a quote. Text is stored exactly as typed, so the backslash is stored too: type the quote alone.";
const MEANT = "A backslash that is meant goes in a code span.";
const backslashFix = (tool: string) =>
  `${BACKSLASHED} Fix each with ${tool}: the old_string carries the backslash as it was stored, and the new_string the quote alone. ${MEANT}`;
const backslashRedo = (how: string) => `${BACKSLASHED} ${how} ${MEANT}`;

/** Where a backslash-quote goes, by the same tool as the chains. */
export const BACKSLASH_REWRITES: Record<VoiceRewrite, string> = {
  todo: backslashFix("edit_todo"),
  doc: backslashFix("edit_doc"),
  epic: backslashRedo("Rewrite each with update_epic."),
  title: backslashRedo("Rewrite it with set_title."),
  question: backslashRedo("Don't reword this batch: a refill repeats it word for word, which is how its answers reach you. Write the next question without one."),
  unstored: backslashRedo(`${UNSTORED}. ${CHECKED_AGAIN}`),
  amendment: backslashRedo("Redraw the amendment with draft_amendment."),
  ask: backslashFix("edit_todo (a step with show_ask_working)"),
  trust: backslashFix("edit_todo (the amendment with draft_amendment)"),
  proposal: backslashRedo("A reply stays as sent, so write the next one without; a title, line, point or what-changed line changes with the proposal's next version."),
  journey: backslashRedo("Rewrite each with update_journey."),
  slide: backslashRedo("Rewrite each with edit_slide."),
  acceptance: backslashRedo("Rewrite the criteria with set_acceptance."),
  gone: backslashRedo("This text has left afk for another team's tracker and can't be taken back, so write the next one without."),
  command: backslashRedo("A command stays as handed over, so write the next one without."),
};

/** How many words either side of a chain its entry shows. */
const AROUND = 4;

/** A run of text that is not the writer's own prose, masked as one break the same length. */
const mask = (s: string) => "|" + " ".repeat(Math.max(0, s.length - 1));

/**
 * The writer's own prose in a text: code spans, fenced blocks, block quotes
 * and text in double quotation marks blanked, line for line, so a chain
 * there is neither named nor joined to the words either side of it. With
 * `quoted`, block quotes and quotation marks are kept, and only code goes.
 */
export function proseOnly(text: string, { quoted = false }: { quoted?: boolean } = {}): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const opens = /^\s*(```+|~~~+)/.exec(line);
      if (fence) {
        if (opens && opens[1][0] === fence[0] && opens[1].length >= fence.length) fence = null;
        return "";
      }
      if (opens) {
        fence = opens[1];
        return "";
      }
      if (quoted) return line.replace(/(`+)[^`]*?\1/g, mask);
      if (/^\s*>/.test(line)) return "";
      return line
        .replace(/(`+)[^`]*?\1/g, mask)
        .replace(/"[^"]*"/g, mask)
        .replace(/“[^”]*”/g, mask);
    })
    .join("\n");
}

/**
 * Each chain in a text, with up to `AROUND` words either side, as written:
 * found in its prose (`proseOnly` keeps every offset), quoted from the text.
 */
function chainsInContext(text: string): { chain: string; said: string }[] {
  const prose = proseOnly(text);
  const lines = prose.split("\n");
  const written = text.split("\n");
  const seen = new Map<number, number>();
  return possessiveChains(prose).map(({ line, chain }) => {
    const tokens = [...lines[line - 1].matchAll(/\S+/g)].filter((t) => !/^\|+$/.test(t[0]));
    const words = chain.split(" ");
    const bare = tokens.map((t) => bareWord(t[0]));
    // The nth chain on a line is found after the one before it.
    const from = seen.get(line) ?? 0;
    let at = -1;
    for (let i = from; i <= bare.length - words.length && at < 0; i++) {
      if (words.every((w, k) => bare[i + k] === w)) at = i;
    }
    if (at < 0) return { chain, said: chain };
    seen.set(line, at + 1);
    const first = tokens[Math.max(0, at - AROUND)];
    const last = tokens[Math.min(tokens.length, at + words.length + AROUND) - 1];
    const said = written[line - 1].slice(first.index, last.index + last[0].length);
    return { chain, said: `${first !== tokens[0] ? "…" : ""}${said}${last !== tokens[tokens.length - 1] ? "…" : ""}` };
  });
}

/**
 * The chains a call adds: those in the prose of `text`, less those the text
 * it replaces (`before`) already had, chain for chain, so a writer is never
 * told off for words it didn't write.
 */
export function addedChains(text: string, before?: string): string[] {
  const had = new Map<string, number>();
  for (const { chain } of possessiveChains(proseOnly(before ?? ""))) {
    const key = chain.toLowerCase();
    had.set(key, (had.get(key) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const { chain, said } of chainsInContext(text)) {
    const key = chain.toLowerCase();
    const left = had.get(key) ?? 0;
    if (left > 0) had.set(key, left - 1);
    else added.push(said);
  }
  return added;
}

/** Pages whose cards are no Inbox item: a sentence naming one leaves its cards alone. */
const CARD_PAGES = /\b(Activity|Settings|Overview|Kick-off|Plan)\b/;

/** A capital word before "card" that names no card: a determiner or pronoun opening a sentence. */
const OPENERS = new Set(["a", "an", "the", "your", "his", "her", "their", "its", "my", "our", "this", "that", "each", "every", "one", "no", "any", "stored", "open"]);

/** Cards that were never afk's. */
const OTHER_CARDS = new Set(["bank", "credit", "debit", "sim", "gift", "sd", "graphics", "network"]);

/**
 * Each "card" in a text's prose that calls an item for a person a card
 * (AFK-7231), with up to `AROUND` words either side, as written. Left alone:
 * one after a name ("the Credentials card", "its Activity card"), one in a
 * sentence naming the page it sits on ("the Do's card on Activity"), and a
 * bank card. A heuristic, so a warning and never a refusal.
 */
function cardsInContext(text: string): { key: string; said: string }[] {
  const prose = proseOnly(text);
  const lines = prose.split("\n");
  const written = text.split("\n");
  const found: { key: string; said: string }[] = [];
  lines.forEach((line, i) => {
    const tokens = [...line.matchAll(/\S+/g)].filter((t) => !/^\|+$/.test(t[0]));
    // A sentence ends at a full stop, a question or exclamation mark, or a semicolon, before a space.
    const ends = [...line.matchAll(/[.!?;](?=\s|$)/g)].map((m) => m.index);
    const sentenceOf = (at: number) => {
      const from = Math.max(-1, ...ends.filter((e) => e < at));
      const to = Math.min(line.length, ...ends.filter((e) => e >= at));
      return line.slice(from + 1, to + 1);
    };
    tokens.forEach((t, k) => {
      if (!/^cards?$/i.test(bareWord(t[0])) || t[0].includes("_") || t[0].includes("`")) return;
      const before = k > 0 ? tokens[k - 1][0].replace(/^[("'“]+|[)"'”,:]+$/g, "") : "";
      if (/^\p{Lu}/u.test(before) && !OPENERS.has(before.toLowerCase())) return;
      if (OTHER_CARDS.has(before.toLowerCase())) return;
      if (CARD_PAGES.test(sentenceOf(t.index))) return;
      const first = tokens[Math.max(0, k - AROUND)];
      const last = tokens[Math.min(tokens.length, k + 1 + AROUND) - 1];
      const said = written[i].slice(first.index, last.index + last[0].length);
      found.push({
        key: `${bareWord(before)} ${bareWord(t[0])}`.toLowerCase(),
        said: `${first !== tokens[0] ? "…" : ""}${said}${last !== tokens[tokens.length - 1] ? "…" : ""}`,
      });
    });
  });
  return found;
}

/**
 * The cards a call adds, as `addedChains` does chains: those the text it
 * replaces already had, by the word before each, are not the call's.
 */
export function addedCards(text: string, before?: string): string[] {
  const had = new Map<string, number>();
  for (const { key } of cardsInContext(before ?? "")) had.set(key, (had.get(key) ?? 0) + 1);
  const added: string[] = [];
  for (const { key, said } of cardsInContext(text)) {
    const left = had.get(key) ?? 0;
    if (left > 0) had.set(key, left - 1);
    else added.push(said);
  }
  return added;
}

/**
 * Each word in a text that carries a backslash before a straight quote
 * (AFK-8105), outside code spans and fenced blocks, with up to `AROUND` words
 * either side, as written. A block quote or quoted words are read too: a
 * backslash typed there is as much a slip.
 */
function backslashesInContext(text: string): { key: string; said: string }[] {
  const lines = proseOnly(text, { quoted: true }).split("\n");
  const written = text.split("\n");
  const found: { key: string; said: string }[] = [];
  lines.forEach((line, i) => {
    const tokens = [...line.matchAll(/\S+/g)].filter((t) => !/^\|+$/.test(t[0]));
    tokens.forEach((t, k) => {
      if (!/\\["']/.test(t[0])) return;
      const first = tokens[Math.max(0, k - AROUND)];
      const last = tokens[Math.min(tokens.length, k + 1 + AROUND) - 1];
      const said = written[i].slice(first.index, last.index + last[0].length);
      found.push({ key: t[0], said: `${first !== tokens[0] ? "…" : ""}${said}${last !== tokens[tokens.length - 1] ? "…" : ""}` });
    });
  });
  return found;
}

/**
 * The backslash-quotes a call adds, as `addedCards` does cards: a word the
 * text it replaces already had, backslash and all, is not the call's.
 */
export function addedBackslashes(text: string, before?: string): string[] {
  const had = new Map<string, number>();
  for (const { key } of backslashesInContext(before ?? "")) had.set(key, (had.get(key) ?? 0) + 1);
  const added: string[] = [];
  for (const { key, said } of backslashesInContext(text)) {
    const left = had.get(key) ?? 0;
    if (left > 0) had.set(key, left - 1);
    else added.push(said);
  }
  return added;
}

/** What a call is warned of: the chains it added, the Inbox items it called cards (AFK-7231) and the backslashes it typed before quotes (AFK-8105), each with its line on rewriting. */
export interface VoiceNote {
  chains?: string[];
  rewrite?: string;
  cards?: string[];
  cardRewrite?: string;
  backslashes?: string[];
  backslashRewrite?: string;
  /** Why a trust todo's title breaks the rule on its verb (AFK-11188), and how to retitle it. */
  title?: string;
}

/** A piece of text a call wrote, and what it replaced, where it replaced something. */
export interface Written {
  text: string | undefined | null;
  before?: string | null;
}

/**
 * The `voice` field for a call's answer: the chains it added across the
 * texts it wrote, the cards it named (AFK-7231) and the backslashes it typed
 * before quotes (AFK-8105), each with the line on
 * rewriting them. Spread into the answer, it is nothing where the call added
 * none of them.
 */
export function voiceOf(written: Written[], rewrite: VoiceRewrite): { voice?: VoiceNote } {
  const chains = written.flatMap(({ text, before }) => (text ? addedChains(text, before ?? undefined) : []));
  const cards = written.flatMap(({ text, before }) => (text ? addedCards(text, before ?? undefined) : []));
  const backslashes = written.flatMap(({ text, before }) => (text ? addedBackslashes(text, before ?? undefined) : []));
  if (chains.length === 0 && cards.length === 0 && backslashes.length === 0) return {};
  return {
    voice: {
      ...(chains.length > 0 ? { chains, rewrite: VOICE_REWRITES[rewrite] } : {}),
      ...(cards.length > 0 ? { cards, cardRewrite: CARD_REWRITES[rewrite] } : {}),
      ...(backslashes.length > 0 ? { backslashes, backslashRewrite: BACKSLASH_REWRITES[rewrite] } : {}),
    },
  };
}

/** The `voice` field with a trust todo's title note beside what `voiceOf` found (AFK-11188); the call still succeeds. */
export function withTitleNote(found: { voice?: VoiceNote }, note: string | null): { voice?: VoiceNote } {
  return note ? { voice: { ...found.voice, title: note } } : found;
}

/**
 * A tool's JSON answer with the `voice` field added, for the tools whose
 * answer is built elsewhere. An answer that isn't a JSON object gets the
 * field as a line of its own beneath it.
 */
export function withVoice(answer: string, written: Written[], rewrite: VoiceRewrite): string {
  const { voice } = voiceOf(written, rewrite);
  if (!voice) return answer;
  try {
    const parsed: unknown = JSON.parse(answer);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, voice });
  } catch {
    // Prose: the field goes beneath it.
  }
  return `${answer}\n${JSON.stringify({ voice })}`;
}
