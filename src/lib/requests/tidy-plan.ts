import { ANSWER_LIMITS, REQUEST_LIMITS, type AnswerSource } from "../domain/requests";
import { openRequestsOfTeam, requestEvents } from "../store/bound/teams";
import type { StoredRequest } from "../store/requests";
import { PressRefused } from "./team-press";
import { sourceOf } from "./tidy-source";

/**
 * A tidy read whole before anything is written (AFK-14298): each part
 * checked against the team's open requests, and refused, naming why, where
 * any part is wrong.
 */

export interface TidyGave {
  merges?: { keep: string; merge: string[] }[];
  answered?: { request: string; where: string; words: string }[];
  rewrites?: { request: string; title: string; need: string }[];
  order?: string[];
}

/** The most of each part one tidy takes: as many as a team's open requests run to at a time (`RAISE_BATCH_MAX`'s reasoning). */
export const TIDY_LIMITS = { requests: 50, where: 200 } as const;

const refuse = (words: string): never => {
  throw new PressRefused(words, 400);
};

function words(v: unknown, what: string, max: number): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (!t) refuse(`${what} is needed.`);
  return t.length > max ? refuse(`${what} is at most ${max} characters.`) : t;
}

function list<T>(v: T[] | undefined, what: string): T[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) refuse(`${what} is a list.`);
  return v.length > TIDY_LIMITS.requests ? refuse(`Give at most ${TIDY_LIMITS.requests} ${what} in one tidy.`) : v;
}

/** A tidy read whole against the team's open requests, every part checked before anything is written. */
export interface TidyPlan {
  merges: { keep: StoredRequest; merge: StoredRequest[] }[];
  answered: { request: StoredRequest; source: AnswerSource; words: string }[];
  rewrites: { request: StoredRequest; title: string; need: string }[];
  order: StoredRequest[] | null;
}

/**
 * What a tidy is read against: the team, its open requests by ref, which of
 * them are raised, and those the tidy merges or closes, each refused where
 * it is named twice.
 */
interface TidyReading {
  team: { id: string; clientId: string; name: string };
  open: StoredRequest[];
  named: (ref: unknown) => StoredRequest;
  raised: (r: StoredRequest) => boolean;
  gone: Set<string>;
  leave: (r: StoredRequest) => void;
}

async function readingOf(team: TidyReading["team"]): Promise<TidyReading> {
  const open = await openRequestsOfTeam(team.id);
  const byRef = new Map(open.map((r) => [r.ref.toUpperCase(), r]));
  const events = await requestEvents(open.map((r) => r.id));
  const gone = new Set<string>();
  return {
    team,
    open,
    named: (ref) => byRef.get(String(ref ?? "").trim().toUpperCase()) ?? refuse(`${String(ref)} isn't an open request of ${team.name}: name only those read_team_requests lists.`),
    raised: (r) => r.request.linkedTodoId !== null || (events.get(r.id)?.raises.length ?? 0) > 0,
    gone,
    leave: (r) => {
      if (gone.has(r.id)) refuse(`${r.ref} is named twice among what the tidy merges and closes: merge or close it once.`);
      gone.add(r.id);
    },
  };
}

/** A request raised in their tracker closes only with its issue there, so the tidy leaves it out of `act`. */
function refuseTracker(r: StoredRequest, act: string): void {
  if (r.request.linkedTodoId) refuse(`${r.ref} was raised in their tracker, so it closes only with its issue there: leave it out of ${act}.`);
}

/** Each merge read: the request kept, never one a tidy merges or closes, and duplicates no further along than it. */
function mergesOf(gave: TidyGave, t: TidyReading): TidyPlan["merges"] {
  const merges = list(gave.merges, "merges").map((m) => {
    const keep = t.named(m.keep);
    refuseTracker(keep, "merges");
    const merge = list(m.merge, "requests to merge").map(t.named);
    if (merge.length === 0) refuse(`Name the requests to merge into ${keep.ref}.`);
    for (const d of merge) mergeable(d, keep, t);
    return { keep, merge };
  });
  const lost = merges.find((m) => t.gone.has(m.keep.id));
  if (lost) refuse(`${lost.keep.ref} is merged or closed, so it can't be kept.`);
  return merges;
}

/** A duplicate that may merge into the request kept. */
function mergeable(d: StoredRequest, keep: StoredRequest, t: TidyReading): void {
  if (d.id === keep.id) refuse(`${keep.ref} can't be merged into itself.`);
  refuseTracker(d, "merges");
  if (t.raised(d) && !t.raised(keep)) refuse(`${d.ref} has been raised with ${t.team.name} and ${keep.ref} hasn't: keep ${d.ref}, the one furthest along, and merge the other into it.`);
  t.leave(d);
}

/** Each request answered elsewhere read, with where it was answered. */
async function answeredOf(gave: TidyGave, t: TidyReading, tidiedFor: string): Promise<TidyPlan["answered"]> {
  return await Promise.all(
    list(gave.answered, "answered requests").map(async (a) => {
      const request = t.named(a.request);
      refuseTracker(request, "what the tidy closes");
      t.leave(request);
      const where = words(a.where, `Where ${request.ref} was answered`, TIDY_LIMITS.where);
      return { request, source: await sourceOf(where, { clientId: t.team.clientId, answers: request, tidiedFor }), words: words(a.words, `The words that answer ${request.ref}`, ANSWER_LIMITS.words) };
    }),
  );
}

/** Each rewrite read: once a request, and never of one the tidy merges or closes. */
function rewritesOf(gave: TidyGave, t: TidyReading): TidyPlan["rewrites"] {
  const rewrites = list(gave.rewrites, "rewrites").map((w) => {
    const request = t.named(w.request);
    refuseTracker(request, "rewrites");
    if (t.gone.has(request.id)) refuse(`${request.ref} is merged or closed by this tidy, so it isn't rewritten.`);
    return { request, title: words(w.title, `${request.ref}'s title`, REQUEST_LIMITS.title), need: words(w.need, `${request.ref}'s need`, REQUEST_LIMITS.need) };
  });
  const twice = rewrites.find((w, i) => rewrites.findIndex((x) => x.request.id === w.request.id) !== i);
  if (twice) refuse(`${twice.request.ref} is rewritten twice: give it one rewrite.`);
  return rewrites;
}

/** What one tidy does, refused whole, naming why, where any part of it is wrong. */
export async function planOf(gave: TidyGave, team: TidyReading["team"], tidiedFor: string): Promise<TidyPlan> {
  const t = await readingOf(team);
  const merges = mergesOf(gave, t);
  const answered = await answeredOf(gave, t, tidiedFor);
  const kept = merges.find((m) => answered.some((a) => a.request.id === m.keep.id));
  if (kept) refuse(`${kept.keep.ref} is kept in a merge and closed as answered: close it, and leave the merge out, or keep it open.`);
  return { merges, answered, rewrites: rewritesOf(gave, t), order: gave.order === undefined ? null : orderOf(gave.order, t) };
}

/** The order of what the tidy leaves open: every one of them, each once. */
function orderOf(order: unknown[], t: TidyReading): StoredRequest[] {
  if (!Array.isArray(order)) refuse("The order is a list of refs.");
  const listed = order.map(t.named);
  const left = t.open.filter((r) => !t.gone.has(r.id));
  const extra = listed.find((r) => t.gone.has(r.id));
  if (extra) refuse(`${extra.ref} is merged or closed by this tidy, so it has no place in the order.`);
  const twice = listed.find((r, i) => listed.indexOf(r) !== i);
  if (twice) refuse(`${twice.ref} is in the order twice.`);
  const missing = left.filter((r) => !listed.includes(r));
  if (missing.length) refuse(`The order leaves out ${missing.map((r) => r.ref).join(", ")}: order every request the tidy leaves open.`);
  return listed;
}

/**
 * Where an answer was found, read whole: a document of the team's client
 * or one of its products, by id, or a request of the client, by ref, other
 * than the one it answers.
 */
