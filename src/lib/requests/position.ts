import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import type { RequestAnswer, RequestEvents, RequestRaise } from "../domain/requests";
import type { StallKind } from "../domain/teams";

/**
 * Where a request stands with its team, and the daily check's stall lines
 * (AFK-14296, part C of AFK-14150's plan), worked out from its raises and
 * answers alone, so the item, the request's page and the check agree.
 */

/** The answers that stand: each not corrected by a later one, oldest first. */
export function standingAnswers(answers: readonly RequestAnswer[]): RequestAnswer[] {
  const corrected = new Set(answers.flatMap((a) => (a.corrects ? [a.corrects] : [])));
  return answers.filter((a) => !corrected.has(a.id));
}

/** The answer an earlier one became, through each correction of it: the one that stands in its place. */
export function latestOf(answers: readonly RequestAnswer[], id: string): RequestAnswer | null {
  let at = answers.find((a) => a.id === id) ?? null;
  for (let next = at && answers.find((a) => a.corrects === at!.id); next; next = answers.find((a) => a.corrects === at!.id)) at = next;
  return at;
}

/** The first and the latest raise, where it was raised. */
export function raisesOf(events: RequestEvents): { first: RequestRaise; latest: RequestRaise; count: number } | null {
  const raises = [...events.raises].sort((a, b) => a.at.localeCompare(b.at));
  return raises.length === 0 ? null : { first: raises[0], latest: raises.at(-1)!, count: raises.length };
}

/** The stall figures, fixed on every installation (Laurence's answer 4 of 16 Dec 2026). */
export const STALL_DAYS = { notRaised: 3, unanswered: 7, quiet: 14 } as const;

const DAY_MS = 86_400_000;

/** Whole days from `then` to `now`. */
export const daysSince = (then: string, now: Date): number => Math.floor((now.getTime() - Date.parse(then)) / DAY_MS);

/** "Raised 12 days ago": calendar days, as a person counts them. */
const calendarDays = (then: string, now: Date): number => differenceInCalendarDays(now, new Date(then));

/** A team's conversations as the stall lines read them: when it last had one, and when its next is booked, each null for none. */
export interface TeamConversations {
  last: string | null;
  next: string | null;
}

/** An open request as the check reads it: when it was filed, and its raises and answers. */
export interface CheckedRequest {
  id: string;
  createdAt: string;
  events: RequestEvents;
}

/**
 * The stall lines a team's open requests and conversations call for now,
 * by key: a request not raised past 3 days; a raised request with no answer
 * 7 days after its latest raise; no conversation past 14 days while requests
 * wait; and a first conversation to book for a team never met, while none
 * is booked ahead. A tracker request
 * is raised by filing, so only its unanswered line can show.
 */
export function stallKeys(requests: readonly CheckedRequest[], conversations: TeamConversations, now: Date): string[] {
  if (requests.length === 0) return [];
  const lines = requests.flatMap((r) => {
    const kind = requestLine(r, now);
    return kind ? [`${kind}:${r.id}`] : [];
  });
  const team = teamLine(conversations.last, conversations.next, now);
  return team ? [...lines, team] : lines;
}

/** A request's own line now, where it calls for one: not raised past the figure, or no answer since its latest raise past it. */
function requestLine(r: CheckedRequest, now: Date): "not_raised" | "unanswered" | null {
  const raised = raisesOf(r.events);
  if (!raised) return daysSince(r.createdAt, now) >= STALL_DAYS.notRaised ? "not_raised" : null;
  return unansweredSince(r.events, raised.latest.at) && daysSince(raised.latest.at, now) >= STALL_DAYS.unanswered ? "unanswered" : null;
}

/** Whether no answer came at or after a raise. */
const unansweredSince = (events: RequestEvents, at: string): boolean => !events.answers.some((a) => a.at >= at);

/**
 * A team's own line while requests wait: never met with no conversation
 * booked ahead, or no conversation past the figure. A booked first
 * conversation makes the never-met line's question untrue until its date
 * passes with nothing filed (AFK-14974).
 */
function teamLine(lastConversationAt: string | null, next: string | null, now: Date): "kickoff" | "quiet" | null {
  if (lastConversationAt === null) return next !== null && Date.parse(next) > now.getTime() ? null : "kickoff";
  return daysSince(lastConversationAt, now) >= STALL_DAYS.quiet ? "quiet" : null;
}

/**
 * Whether a stall line the check put still holds (AFK-14296): what a press
 * reads to take away the lines it ends, and only those. A request's line
 * ends once it is raised (not raised), answered or raised again since (no
 * answer), or no longer open; the team's once it has been met (never met)
 * or a first conversation is booked ahead (never met), or met within the
 * figure (no conversation).
 */
export function stallHolds(key: string, open: readonly CheckedRequest[], conversations: TeamConversations, now: Date): boolean {
  const { kind, requestId } = stallOf(key);
  if (kind === "kickoff" || kind === "quiet") return open.length > 0 && teamLine(conversations.last, conversations.next, now) === kind;
  const r = open.find((x) => x.id === requestId);
  if (!r) return false;
  return kind === "not_raised" ? raisesOf(r.events) === null : requestLine(r, now) === "unanswered";
}

/** A stall line's kind and the request it is about, from its key. */
export function stallOf(key: string): { kind: StallKind; requestId: string | null } {
  const [kind, requestId] = key.split(":");
  return { kind: kind as StallKind, requestId: requestId ?? null };
}

/** "11 Dec": a day as the lines say it. */
const dayWords = (iso: string): string => format(new Date(iso), "d MMM");

/**
 * A request's stall line in words, as the item and its page say it:
 * "Not raised for 6 days", or, counted from the first raise, "Raised 12
 * days ago, last on 11 Dec, no answer" ("Raised 12 days ago, no answer"
 * where it was raised once).
 */
export function requestStallWords(kind: "not_raised" | "unanswered", r: CheckedRequest, now: Date): string {
  const raised = raisesOf(r.events);
  if (kind === "not_raised" || !raised) return `Not raised for ${calendarDays(r.createdAt, now)} days`;
  const ago = `Raised ${calendarDays(raised.first.at, now)} days ago`;
  return raised.count > 1 ? `${ago}, last on ${dayWords(raised.latest.at)}, no answer` : `${ago}, no answer`;
}

/** A team's own stall line in words: no conversation for N days while requests wait, or never met, with a first conversation to book. */
export function teamStallWords(kind: "quiet" | "kickoff", team: { name: string; lastConversationAt: string | null; waiting: number }, now: Date): string {
  if (kind === "kickoff" || !team.lastConversationAt) return `You haven't met ${team.name} yet. Book a first conversation?`;
  const n = team.waiting;
  return `No conversation for ${calendarDays(team.lastConversationAt, now)} days while ${n} ${n === 1 ? "request waits" : "requests wait"}`;
}
