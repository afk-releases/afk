import { ANSWER_LIMITS, CONVERSATION_HOWS, HOW_WORDS, RAISE_BATCH_MAX, RAISE_HOWS, type AnswerFullness, type ConversationHow, type RequestClosing } from "../domain/requests";
import type { Actor } from "../domain/jobs";
import { byPersonIf } from "../domain/todos";
import { getTodo } from "../store/bound/products";
import { getTeam, lockRequest, lockTeam, openRequestsOfTeam, recordEvents, requestEvents, lastConversations, setRequestClosed, setStalls, teamStalls } from "../store/bound/teams";
import { setTodoState } from "../store/bound/todo-writes";
import type { StoredRequest } from "../store/requests";
import type { NewEvent } from "../store/team-item";
import { requestClosedTold, type RequestTellers } from "./close";
import { stallHolds } from "./position";
import { trackerRequestRefusal } from "./press";
import { recordRequest, type RequestActor } from "./record";

/**
 * The holder's presses on a team's requests (AFK-14296, part C of
 * AFK-14150's plan): mark requests raised, one or a batch, with when and
 * how; record an answer in the team's words, from where it came, in full,
 * in part or a no; and correct an answer, which records a new one in its
 * place and keeps the first in History. The routes admit the team's holder
 * and the client's Admins (`addressed`, AFK-14291); each press acts only on
 * the requests of the team its route names. afk never writes a message,
 * picks a channel or names a sender: these record what a person did.
 */

/** A press afk won't take, with why in the person's words: the route's 400, or 409 where the request has moved. */
export class PressRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

const refuse = (words: string, status: 400 | 404 | 409 = 400): never => {
  throw new PressRefused(words, status);
};

/** A when from a body: a date or time no later than now, as an ISO time. */
export function readWhen(v: unknown, now: Date = new Date()): string {
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) refuse("When isn't a date.");
  const at = new Date(v as string);
  return at.getTime() > now.getTime() + 60_000 ? refuse("When can't be later than now.") : at.toISOString();
}

/** A how from a body, among those the press takes. */
export function readHow(v: unknown, among: readonly ConversationHow[]): ConversationHow {
  return (among as readonly unknown[]).includes(v) ? (v as ConversationHow) : refuse(`How is one of ${among.join(", ")}.`);
}

function words(v: unknown, what: string, max: number): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (!t) refuse(`${what} is needed.`);
  return t.length > max ? refuse(`${what} is at most ${max} characters.`) : t;
}

/** The team a press names, refused where it isn't there. */
async function teamOf(teamId: string): Promise<NonNullable<Awaited<ReturnType<typeof getTeam>>>> {
  const team = await getTeam(teamId);
  return team ?? refuse("That team isn't there.", 404);
}

/**
 * The requests a press names, read and locked inside its transaction, each
 * refused, and the press with it, unless it is one of this team's: a batch
 * naming one request of another team is refused whole (the go-ahead check's
 * term 1). The team is held first (`lockTeam`), so a removal either waits
 * for the press and is then refused by the request it reopened, or leaves
 * the press finding no team and writing nothing (AFK-14665).
 */
async function lockedRequests(team: { id: string; name: string }, ids: readonly string[]): Promise<StoredRequest[]> {
  if (!(await lockTeam(team.id))) refuse("That team isn't there.", 404);
  const requests: StoredRequest[] = [];
  for (const id of ids) {
    const r = await lockRequest(id);
    if (!r || r.request.teamId !== team.id) refuse(`${r?.ref ?? "One of those"} isn't a request to ${team.name}, so nothing was marked.`);
    requests.push(r!);
  }
  return requests;
}

/**
 * Mark requests raised with their team, one or a batch: when and how, by
 * the person who pressed. Each is refused, and the batch with it, unless it
 * is an open request to this team. A raise at a meeting or on a call is a
 * conversation with the team (AFK-14150's answer of 17 Dec 2026); one by
 * email or on Teams is not. Ends any stall line it answers, adding none.
 */
export async function raiseRequests(teamId: string, body: { requests?: unknown; at?: unknown; how?: unknown }, by: Actor | null): Promise<{ raised: string[] }> {
  const ids = Array.isArray(body.requests) && body.requests.every((x) => typeof x === "string") ? [...new Set(body.requests as string[])] : refuse("Pick the requests you raised.");
  if (ids.length === 0) refuse("Pick the requests you raised.");
  if (ids.length > RAISE_BATCH_MAX) refuse(`Mark at most ${RAISE_BATCH_MAX} at a time.`);
  const at = readWhen(body.at);
  const how = readHow(body.how, RAISE_HOWS);
  const team = await teamOf(teamId);
  let requests: StoredRequest[] = [];
  const gate = async () => {
    requests = await lockedRequests(team, ids);
    const closed = requests.find((r) => r.state !== "open");
    if (closed) refuse(`${closed.ref} is closed, so it can't be raised. Nothing was marked.`, 409);
  };
  await recordEvents(team, ids.map((id) => ({ kind: "raise", requestId: id, at, how })), by, { gate });
  for (const r of requests) await recordRequest({ productId: r.productId, on: r.ref, by: actorOf(by), what: `Raised ${r.ref} with ${team.name} ${HOW_WORDS[how]}, ${at.slice(0, 10)}` });
  await clearStalls(team.id);
  return { raised: requests.map((r) => r.ref) };
}

/** What `answerRequest` reads of a body. */
export interface AnswerBody {
  request?: unknown;
  words?: unknown;
  saidBy?: unknown;
  at?: unknown;
  how?: unknown;
  fullness?: unknown;
  corrects?: unknown;
}

const FULLNESS: readonly AnswerFullness[] = ["full", "part", "no"];

/**
 * Record an answer to one of a team's requests, in the team's words, or
 * correct an earlier one (`corrects`, an answer on the same request). In
 * full closes it done, a no closes it won't do and wakes the Do on each
 * waiting work, and in part keeps it open; a correction moves the request
 * to match (AFK-14150's answer of 17 Dec 2026). A request raised in a
 * tracker closes only with its issue, so a full answer or a no there is
 * refused. Every answer is a conversation of its how.
 */
export async function answerRequest(teamId: string, body: AnswerBody, by: Actor | null, tell?: RequestTellers): Promise<{ answered: string; state: "open" | "closed" }> {
  const answer = readAnswer(body);
  const team = await teamOf(teamId);
  const { at, how, words: said, saidBy, fullness, corrects } = answer;
  const reason = `${saidBy}, ${HOW_WORDS[how]}: ${said}`;
  // What the request held and where it went, read and written in the press's one transaction.
  let request!: StoredRequest;
  let moved: Moved = { state: "open", closing: null };
  const gate = async () => {
    [request] = await lockedRequests(team, [answer.requestId]);
    await refuseAnswer(request, answer);
  };
  const then = async () => {
    moved = await follow({ request, fullness, reason, by });
  };
  await recordEvents(team, [{ kind: "answer", ...answer }], by, { gate, then });
  const what = corrects ? `Corrected the answer to ${request.ref}` : `Recorded ${team.name}'s answer to ${request.ref}`;
  await recordRequest({ productId: request.productId, on: request.ref, by: actorOf(by), what: `${what}: ${saidBy}, ${HOW_WORDS[how]}, ${at.slice(0, 10)}, ${FULL_WORDS[fullness]}` });
  if (moved.closing) await requestClosedTold({ ...request, state: "closed" }, { how: moved.closing, reason, by: actorOf(by) }, tell);
  await clearStalls(team.id);
  return { answered: request.ref, state: moved.state };
}

/** An answer as a body says it, read whole or refused. */
function readAnswer(body: AnswerBody): Omit<Extract<NewEvent, { kind: "answer"; how: ConversationHow }>, "kind"> {
  const requestId = typeof body.request === "string" ? body.request : refuse("Pick the request it answers.");
  const fullness = (FULLNESS as unknown[]).includes(body.fullness) ? (body.fullness as AnswerFullness) : refuse("Say whether it answers in full, in part, or is a no.");
  return {
    requestId,
    words: words(body.words, "Their answer", ANSWER_LIMITS.words),
    saidBy: words(body.saidBy, "Who said it", ANSWER_LIMITS.saidBy),
    at: readWhen(body.at),
    how: readHow(body.how, CONVERSATION_HOWS),
    fullness,
    corrects: typeof body.corrects === "string" && body.corrects ? body.corrects : null,
  };
}

/**
 * What refuses an answer on this request: a correction of an answer that
 * isn't the request's or has been corrected already, a new answer on a
 * closed request, and a full answer or a no on one raised in a tracker.
 */
export async function refuseAnswer(request: StoredRequest, answer: { fullness: AnswerFullness; corrects: string | null }): Promise<void> {
  const { corrects } = answer;
  if (corrects) await refuseCorrection(request, corrects);
  else if (request.state !== "open") refuse(`${request.ref} is closed: correct its answer rather than adding one.`, 409);
  if (request.request.linkedTodoId && answer.fullness !== "part") {
    const linked = await getTodo(request.request.linkedTodoId);
    refuse(trackerRequestRefusal(request.ref, linked?.issue?.key ?? null), 409);
  }
}

/** A correction names an answer on the same request that nothing has corrected yet. */
async function refuseCorrection(request: StoredRequest, corrects: string): Promise<void> {
  const events = (await requestEvents([request.id])).get(request.id)!;
  if (!events.answers.some((a) => a.id === corrects)) refuse(`That answer isn't one of ${request.ref}'s.`);
  if (events.answers.some((a) => a.corrects === corrects)) refuse("That answer has been corrected already: correct the newer one.", 409);
}

export const FULL_WORDS: Record<AnswerFullness, string> = { full: "in full", part: "in part", no: "a no" };

/** How a request closes on an answer of this fullness; null where it stays open. */
const CLOSING: Record<AnswerFullness, RequestClosing | null> = { full: "answered", no: "no", part: null };

/** Where an answer moved its request: its state now, and how it closed where the answer closed it. */
export type Moved = { state: "open" | "closed"; closing: RequestClosing | null };

/**
 * Move the request to match the answer that now stands: closed as answered
 * or as their no, or open, reopening it first where it closed the other
 * way. The store's writes alone, inside the press's transaction; what the
 * closing tells (Audit, and a no to the waiting Dos, with the answer's
 * words as its reason) follows the commit.
 */
export async function follow({ request, fullness, reason, by }: { request: StoredRequest; fullness: AnswerFullness; reason: string; by: Actor | null }): Promise<Moved> {
  const want = CLOSING[fullness];
  const how = request.state === "closed" ? (request.request.closed?.how ?? null) : null;
  if (request.state === "closed" && how === want) return { state: "closed", closing: null };
  if (request.state === "closed") {
    await setTodoState(byPersonIf(by), request.id, "open", undefined, null, by, false);
    await setRequestClosed(request.id, null);
  }
  if (!want) return { state: "open", closing: null };
  await setTodoState(byPersonIf(by), request.id, "closed", want === "answered" ? "done" : "wont_do", "user", by);
  await setRequestClosed(request.id, { how: want, reason, at: new Date().toISOString() });
  return { state: "closed", closing: want };
}

/** Who a press's Audit row and a closing name: the person, or, on a Mac with no person, someone. */
export const actorOf = (by: Actor | null): RequestActor => (by ? { person: by } : { name: "someone" });

/** A press ends the stall lines it answers, and adds none: only the daily check adds them. Setting the next conversation is one (AFK-14974). */
export async function clearStalls(teamId: string): Promise<void> {
  const [open, stalls, last, team] = await Promise.all([openRequestsOfTeam(teamId), teamStalls([teamId]), lastConversations([teamId]), getTeam(teamId)]);
  const events = await requestEvents(open.map((r) => r.id));
  const checked = open.map((r) => ({ id: r.id, createdAt: r.createdAt, events: events.get(r.id)! }));
  const now = new Date();
  const keep = (stalls.get(teamId) ?? []).filter((s) => stallHolds(s.key, checked, { last: last.get(teamId)?.at ?? null, next: team?.nextConversationAt ?? null }, now)).map((s) => s.key);
  await setStalls(teamId, keep, now.toISOString(), { addNone: true });
}
