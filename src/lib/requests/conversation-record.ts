import { conversationName, NO_CONVERSATION, teamsWords } from "../conversation-words";
import { ANSWER_LIMITS, HOW_WORDS, RAISE_BATCH_MAX, type AnswerFullness, type ConversationHow } from "../domain/requests";
import { TEAM_NOTE_MAX, TEAM_NOTES_SHOWN, TEAM_PEOPLE_MAX, TEAM_PERSON_MAX, type TeamPerson } from "../domain/teams";
import { getTeam, getConversation, learnFromConversation, lockRequest, lockTeam, openRequestsOfTeam, recordConversationEvents } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import type { FiledConversation, NewEvent } from "../store/team-item";
import { requestClosedTold, type RequestTellers } from "./close";
import { recordRequest } from "./record";
import { clearStalls, follow, FULL_WORDS, PressRefused, refuseAnswer, type Moved } from "./team-press";

/**
 * What a filed conversation gave (AFK-14297, part D of AFK-14150's plan),
 * as the `conversation` session that reads it records it: each answer with
 * the words it came from and who said them, each request asked but not
 * answered as raised, who spoke for each team, and what it showed of how a
 * team works. No person confirms them (Laurence, 15 Dec 2026); anyone who
 * may record an answer corrects one on the team's item. Every event is the
 * filed conversation's, by the person who filed it, and Audit names afk as
 * reading it.
 */

/**
 * The most one recording takes. Answers and raises together, as many as
 * one Mark raised… (`RAISE_BATCH_MAX`): each costs the recording about as
 * many statements as a raise costs the press, in its one transaction, and
 * the teams at one conversation rarely hold more than a dozen or so open
 * requests. Notes, a page of the record's (`TEAM_NOTES_SHOWN`), so one
 * conversation's notes never push the team's earlier ones off its first page.
 */
export const RECORD_LIMITS = { requests: RAISE_BATCH_MAX, notes: TEAM_NOTES_SHOWN } as const;

/** An answer as the session gives it: the request by ref, the words it came from, who said them, and how far it answers. */
export interface GivenAnswer {
  request: string;
  quote: string;
  said_by: string;
  fullness: AnswerFullness;
}

/** A request asked but not answered: by ref, with the words it was asked in and who asked, where the transcript has them. */
export interface GivenRaise {
  request: string;
  quote?: string;
  said_by?: string;
}

/** What `record_conversation` takes. */
export interface ConversationGave {
  answers?: GivenAnswer[];
  raises?: GivenRaise[];
  people?: { team: string; name: string; role: string }[];
  notes?: { team: string; text: string }[];
}

const refuse = (words: string, status: 400 | 404 | 409 = 400): never => {
  throw new PressRefused(words, status);
};

/** The filed conversation a session reads, refused where it isn't one or was read already. */
export async function filedConversation(id: string): Promise<FiledConversation> {
  const c = await getConversation(id);
  if (!c || c.transcriptDocId === null) return refuse("That conversation isn't one filed for afk to read.", 404);
  return c;
}

/** The teams there, whole, as a team names them: by name or id, in any case. */
async function teamsThere(c: FiledConversation) {
  const teams = await Promise.all(c.teams.map((t) => getTeam(t.id)));
  return teams.filter((t): t is NonNullable<typeof t> => t !== null);
}

/** What a conversation's reader is told of each team there: its people and its open requests. */
export async function teamsToRead(c: FiledConversation) {
  const teams = await teamsThere(c);
  return Promise.all(teams.map(async (t) => ({ team: t, open: await openRequestsOfTeam(t.id) })));
}

type Team = Awaited<ReturnType<typeof teamsThere>>[number];

function words(v: unknown, what: string, max: number): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (!t) refuse(`${what} is needed.`);
  return t.length > max ? refuse(`${what} is at most ${max} characters.`) : t;
}

function list<T>(v: T[] | undefined, what: string, max: number): T[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) refuse(`${what} is a list.`);
  return v.length > max ? refuse(`Give at most ${max} ${what} in one recording.`) : v;
}

/** The team a person or note names: one of those there, by name or id, ignoring case. */
function teamNamed(teams: Team[], named: unknown): Team {
  const n = typeof named === "string" ? named.trim().toLowerCase() : "";
  return teams.find((t) => t.id === named || t.name.toLowerCase() === n) ?? refuse(`${String(named)} isn't a team at this conversation: name one of ${teams.map((t) => t.name).join(", ")}.`);
}

const FULLNESS: readonly AnswerFullness[] = ["full", "part", "no"];

/** What a recording names, read whole and refused before anything is written. */
function readGave(gave: ConversationGave, teams: Team[]) {
  const answers = list(gave.answers, "answers", RECORD_LIMITS.requests).map((a) => ({
    ref: words(a.request, "An answer's request", 40),
    quote: words(a.quote, "An answer's quote", ANSWER_LIMITS.words),
    saidBy: words(a.said_by, "Who gave an answer", ANSWER_LIMITS.saidBy),
    fullness: (FULLNESS as unknown[]).includes(a.fullness) ? a.fullness : refuse(`The answer to ${a.request} needs a fullness: full, part or no.`),
  }));
  const raises = list(gave.raises, "raises", RECORD_LIMITS.requests).map((r) => ({
    ref: words(r.request, "A raise's request", 40),
    quote: r.quote === undefined || r.quote === "" ? undefined : words(r.quote, "A raise's quote", ANSWER_LIMITS.words),
    saidBy: r.said_by === undefined || r.said_by === "" ? undefined : words(r.said_by, "Who asked", ANSWER_LIMITS.saidBy),
  }));
  const people = list(gave.people, "people", TEAM_PEOPLE_MAX).map((p) => ({
    team: teamNamed(teams, p.team),
    person: { name: words(p.name, "A person's name", TEAM_PERSON_MAX), role: typeof p.role === "string" ? p.role.trim().slice(0, TEAM_PERSON_MAX) : "" } satisfies TeamPerson,
  }));
  const notes = list(gave.notes, "notes", RECORD_LIMITS.notes).map((n) => ({ team: teamNamed(teams, n.team), text: words(n.text, "A note", TEAM_NOTE_MAX) }));
  const refs = [...answers.map((a) => a.ref), ...raises.map((r) => r.ref)];
  if (refs.length > RECORD_LIMITS.requests) refuse(`Give at most ${RECORD_LIMITS.requests} answers and raises together in one recording.`);
  const twice = refs.find((r, i) => refs.indexOf(r) !== i);
  if (twice) refuse(`${twice} is named twice: give each request one answer or one raise.`);
  return { answers, raises, people, notes };
}

/** What a recording did, as the session is told it. */
export interface Recorded {
  answered: { ref: string; state: "open" | "closed" }[];
  raised: string[];
  people: string[];
  notes: number;
}

/**
 * Record what a filed conversation gave, once (AFK-14297): read whole and
 * refused, nothing written, where any request named isn't an open request
 * of a team there, a team named wasn't there, a full answer or a no names a
 * request raised in a tracker, or the conversation was read already. In one
 * transaction: each team given people or notes locked and checked
 * (AFK-14467), each request locked and checked, the answers and raises in
 * the conversation, each request moved as the holder's press moves it, the
 * people and notes, and the conversation marked read. Audit, a closing's
 * tell to the waiting Dos and the stall lines follow the commit.
 */
export async function recordConversation(id: string, gave: ConversationGave, tell?: RequestTellers): Promise<Recorded> {
  const c = await filedConversation(id);
  if (c.readAt) refuse("This conversation has been recorded already: anyone who may record an answer corrects one on the team's item.", 409);
  const teams = await teamsThere(c);
  const read = readGave(gave, teams);
  const at = c.at;
  const how = c.how;
  const locked = new Map<string, Locked>();
  const moved = new Map<string, Moved>();
  const byRef = new Map((await Promise.all(teams.map(async (t) => (await openRequestsOfTeam(t.id)).map((r) => [r.ref, r.id] as const)))).flat());
  const gate = async () => {
    await lockTeamsLearnt(teams, read);
    for (const ref of [...read.answers.map((a) => a.ref), ...read.raises.map((r) => r.ref)]) {
      const requestId = byRef.get(ref) ?? refuse(`${ref} isn't an open request of ${teamsWords(teams.map((t) => t.name))}: name only those read_conversation lists. Nothing was recorded.`);
      const request = await lockRequest(requestId);
      if (!request || request.state !== "open") refuse(`${ref} has closed since it was read. Nothing was recorded.`, 409);
      locked.set(ref, { request: request!, team: teams.find((t) => t.id === request!.request.teamId)! });
    }
    for (const a of read.answers) await refuseAnswer(locked.get(a.ref)!.request, { fullness: a.fullness, corrects: null });
  };
  const then = async () => {
    for (const a of read.answers) moved.set(a.ref, await follow({ request: locked.get(a.ref)!.request, fullness: a.fullness, reason: reasonOf(a, how), by: c.by }));
    for (const t of teams) {
      const people = read.people.filter((p) => p.team.id === t.id).map((p) => p.person);
      const notes = read.notes.filter((n) => n.team.id === t.id).map((n) => n.text);
      if (people.length + notes.length > 0) learnt.push(...(await learnFromConversation(t.id, { conversationId: c.id, people, notes, max: TEAM_PEOPLE_MAX }, c.by)));
    }
  };
  const learnt: string[] = [];
  // The requests' ids are read in the gate, so the events are made from what it locked.
  const events = () => [
    ...read.answers.map((a) => eventOn(locked.get(a.ref)!, { kind: "answer", at, how, words: a.quote, saidBy: a.saidBy, fullness: a.fullness, corrects: null })),
    ...read.raises.map((r) => eventOn(locked.get(r.ref)!, { kind: "raise", at, how, ...(r.quote ? { words: r.quote } : {}), ...(r.saidBy ? { saidBy: r.saidBy } : {}) })),
  ];
  await recordConversationEvents(c.id, events, c.by, { gate, then });
  return await told({ c, read, locked, moved, learnt }, tell);
}

/** Lock each team a recording gives people or notes, so a removal waits for it, refused where one went since it was read (AFK-14467). */
async function lockTeamsLearnt(teams: Team[], read: ReturnType<typeof readGave>): Promise<void> {
  const learns = (t: Team) => read.people.some((p) => p.team.id === t.id) || read.notes.some((n) => n.team.id === t.id);
  for (const t of teams.filter(learns)) {
    if (!(await lockTeam(t.id))) refuse(`${t.name} was removed since this conversation was read. Nothing was recorded.`, 409);
  }
}

type Locked = { request: StoredRequest; team: Team };

/** An event on a locked request, in its team. */
function eventOn(l: Locked, e: DistributiveOmit<NewEvent, "requestId">): { team: Team; event: NewEvent } {
  return { team: l.team, event: { ...e, requestId: l.request.id } as NewEvent };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Why a request closed on this answer, as its closing and the waiting Dos read it. */
const reasonOf = (a: { saidBy: string; quote: string }, how: ConversationHow): string => `${a.saidBy}, ${HOW_WORDS[how]}: ${a.quote}`;

/** After the commit: Audit's rows, a closing's tell, the stall lines it ends, and what the session is told. */
async function told(
  { c, read, locked, moved, learnt }: { c: FiledConversation; read: ReturnType<typeof readGave>; locked: Map<string, Locked>; moved: Map<string, Moved>; learnt: string[] },
  tell?: RequestTellers,
): Promise<Recorded> {
  const name = conversationName(c);
  const byAfk = { name: "afk" };
  const answered: Recorded["answered"] = [];
  for (const a of read.answers) {
    const m = moved.get(a.ref)!;
    const { request } = locked.get(a.ref)!;
    answered.push({ ref: a.ref, state: m.state });
    await recordRequest({ productId: request.productId, on: a.ref, by: byAfk, what: `Recorded the answer to ${a.ref} from ${name}: ${a.saidBy}, ${FULL_WORDS[a.fullness]}` });
    if (m.closing) await requestClosedTold({ ...request, state: "closed" }, { how: m.closing, reason: reasonOf(a, c.how), by: c.by ? { person: c.by } : byAfk }, tell);
  }
  for (const r of read.raises) {
    const { request } = locked.get(r.ref)!;
    await recordRequest({ productId: request.productId, on: r.ref, by: byAfk, what: `Recorded ${r.ref} as raised at ${name}` });
  }
  for (const t of c.teams) await clearStalls(t.id);
  return { answered, raised: read.raises.map((r) => r.ref), people: learnt, notes: read.notes.length };
}


/**
 * What `record_conversation` does for the session started on a filed
 * conversation (AFK-14297), and what it tells the session: what it
 * recorded, or why nothing was, so it calls again put right.
 */
export async function recordConversationFor(sessionId: string, gave: ConversationGave): Promise<string> {
  const { conversationReadBy } = await import("../store/bound/teams");
  const id = await conversationReadBy(sessionId);
  if (!id) return NO_CONVERSATION;
  try {
    const done = await recordConversation(id, gave);
    return recordedWords(done);
  } catch (e) {
    if (e instanceof PressRefused) return `Nothing was recorded: ${e.message} Put it right and call record_conversation again.`;
    throw e;
  }
}

/** What a recording tells its session. */
export function recordedWords(done: Recorded): string {
  const parts = [
    ...done.answered.map((a) => `answered ${a.ref}${a.state === "closed" ? ", now closed" : ", still open"}`),
    ...done.raised.map((r) => `raised ${r}`),
    ...(done.people.length ? [`added ${teamsWords(done.people)} to the teams' people`] : []),
    ...(done.notes ? [`${done.notes} ${done.notes === 1 ? "note" : "notes"} on how the teams work`] : []),
  ];
  return `Recorded: ${parts.length ? parts.join("; ") : "nothing new"}. The conversation is read. End your turn.`;
}
