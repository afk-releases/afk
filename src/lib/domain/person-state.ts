import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import type { Actor } from "./jobs";

/**
 * Where a person stands on an Ask or a request (AFK-14300, part G of
 * AFK-14150's plan): the word the person it is addressed to sets on it.
 * Nothing set reads Not started; On it; or Blocked on…, on one of our
 * people, named with a reason, or on another team, through a request of
 * that team's the Ask then needs. Blocked on afk is an Ask sent back
 * (`ask-send-back.ts`), and Done is its close, so neither is kept here. On a
 * request, raising it is its On it and an answer its Done, so only a block
 * on one of our people is kept. afk sets none of it but two: Done my part
 * and a block on a team whose request is answered each put it back to On
 * it, and tell the person who set it once (`told`).
 */

/** A block on one of our people: who, and the reason that goes to them word for word. */
export interface BlockOnPerson {
  on: "person";
  person: Actor;
  why: string;
}

/** A request a block names, with its product: a `RequestRef`'s shape, kept here so this module reads no other domain slice. */
export type BlockRequest = { id: string; ref: string; productId: string };

/**
 * A block on another team: the team; the person's words, where afk writes
 * the request from them; the request the Ask needs, once one is linked or
 * filed; and, where afk's writing ended without one, when and the judge's
 * reason, null where the session ended with no refusal.
 */
export interface BlockOnTeam {
  on: "team";
  team: { id: string; name: string };
  words: string | null;
  /** The request, with its product, so a reader who can't see that product is sent it unnamed (`personFor`). */
  request: BlockRequest | null;
  failed: { at: string; refused: string | null } | null;
}

/**
 * afk writing a team request from a person's words (AFK-14300): the filing
 * session, when it started, the team and the words. It stands while the
 * session runs, whatever the person sets meanwhile, so the filing finishes
 * and the Ask still needs what it files.
 */
export interface Writing {
  sessionId: string;
  at: string;
  team: { id: string; name: string };
  words: string;
}

export type PersonBlock = BlockOnPerson | BlockOnTeam;

/** Why afk put it back to On it and told the person who set it (AFK-14300): Done my part, or the request answered. */
export type ToldWhy = { by: "part"; person: Actor } | { by: "answer"; team: string; request: string; productId: string };

/**
 * A person's state as the store keeps it on the todo: null where nobody set
 * one, which reads Not started. Not started is kept only while afk still
 * writes a request the person set it back from, so that writing finishes.
 */
export interface PersonState {
  state: "not_started" | "on_it" | "blocked";
  at: string;
  by: Actor;
  block: PersonBlock | null;
  /** Set where afk put it back to On it, until a person sets it again: why, and when it told them. */
  told: { at: string; why: ToldWhy } | null;
  /** afk writing a team request from the person's words, while it does. */
  writing: Writing | null;
}

/** The longest reason or words a block takes: an Ask's reason's own cap. */
export const PERSON_WORDS_MAX = 2000;

/**
 * What a block on another team's box shows (AFK-14300): the request the Ask
 * needs; afk writing one from the words; or why it couldn't. Null on any
 * other state.
 */
export function teamBox(state: PersonState | null): { kind: "request"; request: BlockRequest } | { kind: "writing"; words: string } | { kind: "failed"; words: string | null; refused: string | null } | null {
  const block = teamBlockOf(state);
  if (!block) return null;
  if (block.request) return { kind: "request", request: block.request };
  if (block.failed) return { kind: "failed", words: block.words, refused: block.failed.refused };
  const writing = state!.writing;
  if (writing?.team.id === block.team.id) return { kind: "writing", words: writing.words };
  return { kind: "failed", words: block.words, refused: null };
}

/** The block on another team, where it is blocked on one. */
export function teamBlockOf(state: PersonState | null): BlockOnTeam | null {
  const block = state?.state === "blocked" ? state.block : null;
  return block?.on === "team" ? block : null;
}

/** The person a block names, where it is blocked on one of our people. */
export function blockedOnPerson(state: PersonState | null): Actor | null {
  const block = state?.state === "blocked" ? state.block : null;
  return block?.on === "person" ? block.person : null;
}

/** A day as the control and a row say it, from the reader's clock: "today", "Mon", "11 Dec". */
export function sinceDay(at: string, now: Date = new Date()): string {
  const d = new Date(at);
  const days = differenceInCalendarDays(now, d);
  if (days <= 0) return "today";
  if (days < 7) return format(d, "EEE");
  return format(d, "d MMM");
}

/** Who or what it is blocked on, as the control names it: "Ana Ruiz", "Payments platform". */
export function blockedOnName(block: PersonBlock): string {
  return block.on === "person" ? block.person.name : block.team.name;
}

/** Whether a state reads as set: anything but Not started. */
export function stateSet(state: PersonState | null): state is PersonState {
  return !!state && state.state !== "not_started";
}

/** The state's own words, as the control reads them: "Not started", "On it", "Blocked on Ana Ruiz". */
export function stateWords(state: PersonState | null): string {
  if (!stateSet(state)) return "Not started";
  if (state.state === "on_it" || !state.block) return "On it";
  return `Blocked on ${blockedOnName(state.block)}`;
}

/** Why afk told the person who set it, as their row says: "Ana Ruiz did their part"; "Payments platform answered ACME-161". */
export function toldWords(why: ToldWhy): string {
  if (why.by === "part") return `${why.person.name} did their part`;
  return why.request ? `${why.team} answered ${why.request}` : `${why.team} answered a request`;
}

/**
 * The Ask's row's last line for whoever's word it is (AFK-14300): "On it ·
 * since Mon", "Blocked on Ana Ruiz · since today", or, where afk put it
 * back, "On it · Ana Ruiz did their part". Others read it with whose word
 * it is first, "Jo Bell · On it · since Mon".
 */
export function rowStateLine(state: PersonState, readerId: string | null, now: Date = new Date()): string {
  const own = readerId !== null && state.by.id === readerId;
  const tail = state.state === "on_it" && state.told ? toldWords(state.told.why) : `since ${sinceDay(state.at, now)}`;
  const line = `${stateWords(state)} · ${tail}`;
  return own ? line : `${state.by.name} · ${line}`;
}

/** The Ask's row for the person it is blocked on: "Blocked on you · Jo Bell's Ask". */
export function blockedOnYouLine(state: PersonState): string {
  return `Blocked on you · ${state.by.name}'s Ask`;
}

/**
 * The state as a waits-on line adds it (AFK-14300): "on it since Mon",
 * "blocked on Ana Ruiz since today". Null for Not started, which prints
 * nothing.
 */
export function waitStateWords(state: PersonState | null, now: Date = new Date()): string | null {
  if (!stateSet(state)) return null;
  const words = stateWords(state);
  return `${words.charAt(0).toLowerCase()}${words.slice(1)} since ${sinceDay(state.at, now)}`;
}

/**
 * Whose word it is and the state, as a wait on the Ask says it (AFK-14300):
 * "Jo Bell · on it since Mon", "Jo Bell · blocked on Ana Ruiz since today".
 * Null for Not started, which prints nothing.
 */
export function waitOnAskWords(state: PersonState | null | undefined, now: Date = new Date()): string | null {
  const words = waitStateWords(state ?? null, now);
  return words && state ? `${state.by.name} · ${words}` : null;
}

/**
 * Where a Guest stands on their own Ask, as they are sent it (AFK-14300): On
 * it, set by them, with nothing of a block, a telling or afk's writing, any
 * of which names someone else; nothing otherwise.
 */
export function ownStatePart(state: PersonState | null | undefined, readerId: string | null): { person?: PersonState } {
  const own = state?.state === "on_it" ? state.by.id === readerId : false;
  return own ? { person: { ...state!, block: null, told: null, writing: null } } : {};
}

