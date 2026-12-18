import type { Actor } from "../domain/jobs";
import { blockedOnPerson, PERSON_WORDS_MAX, type PersonState, type BlockOnTeam } from "../domain/person-state";
import { byPerson, type Todo } from "../domain/todos";
import { isSentBack } from "../holds";
import type { RequestRef } from "../domain/requests";
import { log } from "../log";
import { addTodoNeeds } from "../store/bound/needs";
import { getProduct } from "../store/bound/products";
import { changePersonState, changeTeamBlock, getTeam, openRequestsOfTeam, personStates } from "../store/bound/teams";

/**
 * A person's press on where they stand on an Ask or a request (AFK-14300,
 * part G of AFK-14150's plan), as `PATCH /api/todos/[id]` takes it under
 * `person`. On an Ask: Not started, On it, Blocked on one of our people,
 * Blocked on another team, which links an open request of that team or has
 * afk write one from the person's words, and Done my part, the press of
 * the person it is blocked on. On a request, raising it is its On it, so
 * only a block on one of our people, and taking it back, are kept. A Guest
 * an Ask is assigned to sets Not started and On it alone. Blocked on afk is
 * Can't do this… (`ask-send-back.ts`), and Done the Ask's close; neither
 * comes here.
 */

/** A press refused, in the presser's words, with its status. */
export class StateRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

const refuse = (words: string, status: 400 | 403 | 404 | 409 = 400): never => {
  throw new StateRefused(words, status);
};

/** What a press says, as the body's `person` carries it. */
export type StatePress =
  | { set: "not_started" }
  | { set: "on_it" }
  | { set: "blocked"; on: "person"; person: string; why: string }
  | { set: "blocked"; on: "team"; team: string; request?: string; words?: string }
  | { set: "done_my_part" };

/** Who presses, whether only as a Guest, and who may be named as one of our people on this todo's product. */
export interface Presser {
  person: Actor;
  guest: boolean;
  /** The name of someone who can act on the todo's product, where they can: whom a block on one of our people may name. */
  actorName: (personId: string) => string | null;
  /** Whether the presser sees a product: a block links only a request on one they see, as the team's brief lists them. */
  sees: (productId: string) => boolean;
}

/** Starts afk's writing of a team request from the person's words, as `sessionStarts` does, handed in so this module names no session code. */
export type StartFiler = (filing: { askId: string; team: { id: string; name: string }; clientId: string; person: string; words: string }, claim: (sessionId: string) => Promise<boolean>) => Promise<string | null>;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The presses that carry nothing but themselves. */
const PLAIN = new Set<unknown>(["not_started", "on_it", "done_my_part"]);

/** A block's reader, by what it is blocked on. */
const BLOCKS: Record<string, (b: Record<string, unknown>) => StatePress> = { person: personPress, team: teamPress };

/** The press the body's `person` says, or the refusal saying what is wrong with it. */
export function readPress(v: unknown): StatePress {
  const b = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (PLAIN.has(b.set)) return { set: b.set } as StatePress;
  const block = b.set === "blocked" ? BLOCKS[String(b.on)] : undefined;
  return block ? block(b) : refuse("Say where you stand: not_started, on_it, blocked or done_my_part.");
}

function personPress(b: Record<string, unknown>): StatePress {
  const why = text(b.why);
  if (!text(b.person)) refuse("Pick who it is blocked on.");
  if (!why) refuse("Say why it is blocked on them: it goes to them word for word.");
  if (why.length > PERSON_WORDS_MAX) refuse(`A reason is at most ${PERSON_WORDS_MAX.toLocaleString("en-GB")} characters.`);
  return { set: "blocked", on: "person", person: text(b.person), why };
}

function teamPress(b: Record<string, unknown>): StatePress {
  const words = text(b.words);
  if (!text(b.team)) refuse("Pick the team it is blocked on.");
  if (!text(b.request) && !words) refuse("Link one of their open requests, or say what you need from them.");
  if (words.length > PERSON_WORDS_MAX) refuse(`What you need is at most ${PERSON_WORDS_MAX.toLocaleString("en-GB")} characters.`);
  return { set: "blocked", on: "team", team: text(b.team), ...(text(b.request) ? { request: text(b.request) } : { words }) };
}

/** What a Guest may set (AFK-14300): Not started and On it alone. */
const GUEST_SETS = new Set<StatePress["set"]>(["not_started", "on_it"]);

/** Whether a press blocks it on another team. */
const onTeam = (press: StatePress): boolean => press.set === "blocked" && press.on === "team";

/** What no press may be made on, in the order they are read, each with the presser's words. */
const REFUSALS: { when: (todo: Todo, press: StatePress, guest: boolean) => boolean; words: (todo: Todo) => string }[] = [
  { when: (t) => t.state !== "open" || !STATED.has(t.hold), words: (t) => `${t.ref} is no open Ask or request, so nobody stands anywhere on it.` },
  { when: (t) => !!t.clickOp, words: (t) => `${t.ref} is a click op: it is one act, approved and signed in for, and takes no state.` },
  { when: (t) => t.hold === "ask" && isSentBack(t), words: (t) => `${t.ref} went back to the ops manager: it comes back to your Inbox once the steps are rewritten.` },
  { when: (t, p) => t.hold === "request" && p.set === "on_it", words: () => "On a request, raising it is On it: mark it raised on the team's Inbox item." },
  { when: (t, p) => t.hold === "request" && onTeam(p), words: () => "A request can be blocked on one of our people, never on another team." },
  { when: (_t, p, guest) => guest && !GUEST_SETS.has(p.set), words: () => "As a Guest you set Not started or On it on an Ask assigned to you, or press Can't do this…." },
];

/** The holds a person says where they stand on. */
const STATED = new Set<Todo["hold"]>(["ask", "request"]);

/** Why this todo takes no such press, or null. */
function todoRefusal(todo: Todo, press: StatePress, guest: boolean): string | null {
  return REFUSALS.find((r) => r.when(todo, press, guest))?.words(todo) ?? null;
}

/** A state set by the person themselves: nothing told, and afk's writing, where it runs, left to finish. */
function set(by: Actor, now: PersonState | null, state: PersonState["state"], block: PersonState["block"] = null): PersonState {
  return { state, at: new Date().toISOString(), by, block, told: null, writing: now?.writing ?? null };
}

/** Not started: nothing kept, but afk's writing where it still runs. */
function notStarted(by: Actor, now: PersonState | null): PersonState | null {
  return now?.writing ? set(by, now, "not_started") : null;
}

/** Blocked on one of our people who can act on its product, never the presser. */
function blockOnPerson(now: PersonState | null, press: Extract<StatePress, { on: "person" }>, presser: Presser): PersonState {
  if (press.person === presser.person.id) refuse("Pick someone else: it stays yours.");
  const name = presser.actorName(press.person) ?? refuse("Pick someone who can act on this product.");
  return set(presser.person, now, "blocked", { on: "person", person: { id: press.person, name }, why: press.why });
}

/** Done my part, by the person it is blocked on alone: back to On it, the person who set it told once. */
function donePart(now: PersonState | null, presser: Presser): PersonState {
  if (!now || blockedOnPerson(now)?.id !== presser.person.id) return refuse("Only the person it is blocked on presses Done my part.", 403);
  const at = new Date().toISOString();
  return { ...now, state: "on_it", at, block: null, told: { at, why: { by: "part", person: presser.person } } };
}

/** The team a block names: one of the client's. */
async function teamOf(todo: Todo, teamId: string): Promise<{ id: string; name: string; clientId: string }> {
  const [team, product] = await Promise.all([getTeam(teamId), getProduct(todo.productId)]);
  if (!team || team.clientId !== product?.clientId) return refuse("That team isn't one of this client's.", 404);
  return { id: team.id, name: team.name, clientId: team.clientId };
}

/** An open request of the team on a product the presser sees, by its ref or id, which the Ask then needs; one they can't see is refused as one that isn't. */
async function linkedRequest(teamId: string, todo: Todo, named: string, presser: Presser): Promise<RequestRef> {
  const r = (await openRequestsOfTeam(teamId)).find((o) => (o.id === named || o.ref.toLowerCase() === named.toLowerCase()) && presser.sees(o.productId));
  if (!r) return refuse(`${named} is not an open request of that team's.`, 404);
  await addTodoNeeds(byPerson(presser.person), todo.id, [r.id]);
  return { id: r.id, ref: r.ref, productId: r.productId };
}

/**
 * Set where the presser stands, as the press says. A block on another team
 * with words starts afk's writing of the request. Resolves to the state now
 * standing, null for Not started.
 */
export async function pressState(todo: Todo, press: StatePress, presser: Presser, startFiler: StartFiler): Promise<PersonState | null> {
  const refused = todoRefusal(todo, press, presser.guest);
  if (refused) refuse(refused, presser.guest ? 403 : 409);
  if (press.set === "blocked" && press.on === "team") return await blockOnTeam(todo, press, presser, startFiler);
  const written = await changePersonState(todo.id, (now) => {
    if (press.set === "not_started") return notStarted(presser.person, now);
    if (press.set === "on_it") return set(presser.person, now, "on_it");
    if (press.set === "done_my_part") return donePart(now, presser);
    return blockOnPerson(now, press, presser);
  });
  return written === undefined ? refuse(`${todo.ref} is no open Ask or request now.`, 409) : written;
}

/** A block on a team, by the presser, now. */
function teamBlock(by: Actor, now: PersonState | null, team: { id: string; name: string }, rest: Omit<BlockOnTeam, "on" | "team">): PersonState {
  return set(by, now, "blocked", { on: "team", team: { id: team.id, name: team.name }, ...rest });
}

/**
 * Blocked on another team: an open request of theirs linked, which the Ask
 * then needs; or afk set writing one from the words. The state names the
 * filing session before its spec is read, so the session finds the Ask it
 * writes for; a start that never comes up reads as afk couldn't write it.
 * Each write takes the team's lock (`changeTeamBlock`), so a team removed
 * since `teamOf` read it is refused as one that isn't the client's, with
 * nothing written, and the filing's claim fails (AFK-14504).
 */
async function blockOnTeam(todo: Todo, press: Extract<StatePress, { on: "team" }>, presser: Presser, startFiler: StartFiler): Promise<PersonState | null> {
  const team = await teamOf(todo, press.team);
  if (press.request) {
    const request = await linkedRequest(team.id, todo, press.request, presser);
    return teamWritten(await changeTeamBlock(todo.id, team.id, (now) => teamBlock(presser.person, now, team, { words: null, request, failed: null })));
  }
  const words = press.words!;
  let state: PersonState | null = null;
  const started = await startFiler({ askId: todo.id, team, clientId: team.clientId, person: presser.person.name, words }, async (sessionId) => {
    const writing = { sessionId, at: new Date().toISOString(), team: { id: team.id, name: team.name }, words };
    state = (await changeTeamBlock(todo.id, team.id, (now) => ({ ...teamBlock(presser.person, now, team, { words, request: null, failed: null }), writing }))) || null;
    return state !== null;
  }).catch((e: Error) => (log.warn("person-state", `afk's writing of a request for ${todo.ref} didn't start: ${e.message}`), null));
  if (started) return state;
  return teamWritten(await changeTeamBlock(todo.id, team.id, (now) => ({ ...teamBlock(presser.person, now, team, { words, request: null, failed: { at: new Date().toISOString(), refused: null } }), writing: null })));
}

/** What a block's write left: the state, null where the todo is no open Ask or request now, refused 404 where the team has gone. */
function teamWritten(written: PersonState | undefined | false): PersonState | null {
  return written === false ? refuse("That team isn't one of this client's.", 404) : (written ?? null);
}

/** The state on one todo, or null. */
export async function personStateOf(todoId: string): Promise<PersonState | null> {
  return (await personStates([todoId])).get(todoId) ?? null;
}
