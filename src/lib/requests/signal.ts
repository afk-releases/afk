import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import type { RequestEvents, RequestPlace, RequestSignal, TodoRequest } from "../domain/requests";
import { raisesOf, STALL_DAYS, standingAnswers } from "./position";

export type { RequestSignal };

/**
 * Where a request stands, as the waits on it say it (AFK-14299, part F of
 * AFK-14150's plan): Activity's card, Plan's row, the journey's Plan step,
 * each request row under Needs, the briefing's teams line and `read_teams`
 * all read this one reading, so they say the same. Each line separates our
 * side from theirs: not raised waits on whoever holds the team, raised waits
 * on the team. Pure and browser-safe; `signal-read.ts` gathers its facts.
 */

/** A request as this reads it: its todo's id, ref, state and filing time, and its own part. */
export interface SignalledRequest {
  id: string;
  ref: string;
  state: "open" | "closed";
  createdAt: string;
  request: Pick<TodoRequest, "closed" | "linkedTodoId">;
}

const DAY_MS = 86_400_000;

/** Where one request stands now, from its raises and answers and its team. */
export function signalOf(
  r: SignalledRequest,
  events: RequestEvents,
  team: { name: string; holder: { id: string | null; name: string } | null } | null,
  now: Date,
): RequestSignal {
  const raised = raisedOf(r, events);
  const last = standingAnswers(events.answers).sort((a, b) => a.at.localeCompare(b.at)).at(-1) ?? null;
  const closed = r.state === "closed" ? r.request.closed : null;
  const place = closed ? CLOSED_PLACE[closed.how] : openPlace(raised.latest, last);
  return {
    id: r.id,
    ref: r.ref,
    ...teamFields(team),
    place,
    filedAt: r.createdAt,
    firstRaisedAt: raised.first,
    latestRaisedAt: raised.latest,
    answeredAt: answeredOf(last, closed),
    closedAt: closed ? closed.at : null,
    stalled: stalledAt(place, raised.latest ?? r.createdAt, now),
  };
}

/** The team by name and who holds it, or neither where it has been removed. */
function teamFields(team: { name: string; holder: { id: string | null; name: string } | null } | null): Pick<RequestSignal, "team" | "holder"> {
  return team ? { team: team.name, holder: team.holder } : { team: null, holder: null };
}

/** Its first and latest raise, null where it wasn't raised; a request filed in a team's tracker was raised by its filing, which records no raise (AFK-14295). */
function raisedOf(r: SignalledRequest, events: RequestEvents): { first: string | null; latest: string | null } {
  const raised = raisesOf(events);
  if (raised) return { first: raised.first.at, latest: raised.latest.at };
  return r.request.linkedTodoId ? { first: r.createdAt, latest: r.createdAt } : { first: null, latest: null };
}

/** An open request's place: not raised, raised and waiting, or answered in part since its latest raise. */
function openPlace(latestRaise: string | null, last: { at: string; fullness: string } | null): RequestPlace {
  if (latestRaise === null) return "not_raised";
  return last?.fullness === "part" && last.at >= latestRaise ? "part" : "raised";
}

/** A closed request's place, by how it closed. */
const CLOSED_PLACE: Record<NonNullable<TodoRequest["closed"]>["how"], RequestPlace> = { answered: "answered", no: "no", unneeded: "closed", withdrawn: "closed", merged: "closed" };

/** When the answer that stands came, else when it closed as answered, where no answer on record says when. */
function answeredOf(last: { at: string } | null, closed: TodoRequest["closed"]): string | null {
  if (last) return last.at;
  return closed?.how === "answered" ? closed.at : null;
}

/** Past a stall figure: not raised 3 days from filing, or raised with no answer 7 days from the latest raise, `since` being whichever. */
function stalledAt(place: RequestPlace, since: string, now: Date): boolean {
  const days = STALL_DAYS[place === "not_raised" ? "notRaised" : "unanswered"];
  return (place === "not_raised" || place === "raised") && now.getTime() - Date.parse(since) >= days * DAY_MS;
}

/** Calendar days from `then` to `now`, as a person counts them: "6 days", "1 day", "today". */
function daysWords(then: string, now: Date): string {
  const n = Math.max(0, differenceInCalendarDays(now, new Date(then)));
  return n === 0 ? "today" : n === 1 ? "1 day" : `${n} days`;
}

/** "12 days ago", "yesterday", "today". */
function agoWords(then: string, now: Date): string {
  const n = Math.max(0, differenceInCalendarDays(now, new Date(then)));
  return n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
}

/** "16 Dec". */
const dayWords = (iso: string): string => format(new Date(iso), "d MMM");

/** The team as a line names it, where it has been removed. */
const teamName = (s: RequestSignal): string => s.team ?? "a team that has been removed";

/** Whom a request not yet raised waits on, the reader as "you": its holder, else the client's Admins, as the team's item is addressed. */
function raiserName(s: RequestSignal, readerId: string | null): string {
  if (!s.holder) return "an Admin";
  return s.holder.id !== null && s.holder.id === readerId ? "you" : s.holder.name;
}

/** What it waits on once raised: "no answer", or "answered in part". */
const theirSide = (s: RequestSignal): string => (s.place === "part" ? "answered in part" : "no answer");

/**
 * A request's position on its row under Needs and in `read_teams`: "Not
 * raised · 6 days", "Raised 12 days ago, no answer", "Answered 16 Dec".
 * A raised request counts from its first raise, as the stall line does.
 */
export function positionWords(s: RequestSignal, now: Date): string {
  switch (s.place) {
    case "not_raised":
      return `Not raised · ${daysWords(s.filedAt, now)}`;
    case "raised":
    case "part": {
      const ago = agoWords(s.firstRaisedAt!, now);
      return `Raised ${ago}, ${theirSide(s)}`;
    }
    case "answered":
      return `Answered ${dayWords(s.answeredAt ?? s.closedAt!)}`;
    case "no":
      return `They said no ${dayWords(s.closedAt!)}`;
    case "closed":
      return `Closed ${dayWords(s.closedAt!)}`;
  }
}

/**
 * What a card waiting on a request says, Activity's Waiting on people line:
 * "Waiting on Jo Bell to raise it with Payments platform · 6 days" before
 * it is raised, "Waiting on Payments platform · raised 12 days ago, no
 * answer" once it is. Null once it has closed, since it waits on nobody.
 */
export function waitingWords(s: RequestSignal, now: Date, readerId: string | null = null): string | null {
  if (s.place === "not_raised") return `Waiting on ${raiserName(s, readerId)} to raise it with ${teamName(s)} · ${daysWords(s.filedAt, now)}`;
  if (s.place === "raised" || s.place === "part") return `Waiting on ${teamName(s)} · raised ${agoWords(s.firstRaisedAt!, now)}, ${theirSide(s)}`;
  return null;
}

/**
 * Plan's waits-on slot for the same wait: "waits on Payments platform ·
 * raised 12 days ago" or "waits on Jo Bell to raise it · 6 days". Null once
 * it has closed.
 */
export function planWaitsWords(s: RequestSignal, now: Date, readerId: string | null = null): string | null {
  if (s.place === "not_raised") return `waits on ${raiserName(s, readerId)} to raise it · ${daysWords(s.filedAt, now)}`;
  if (s.place === "raised" || s.place === "part") return `waits on ${teamName(s)} · raised ${agoWords(s.firstRaisedAt!, now)}`;
  return null;
}
