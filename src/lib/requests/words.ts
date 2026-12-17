import { format } from "date-fns/format";
import { HOW_WORDS, type RequestAnswer, type RequestEvents, type RequestRaise } from "../domain/requests";
import { standingAnswers } from "./position";

/**
 * How a request's raises and answers read (AFK-14296), on its pill, its
 * row on the team's item and its History: one set of words for the item,
 * the request's page and the dialogs.
 */

/** "8 Dec": a day as a request's lines say it. */
export const dayOf = (iso: string): string => format(new Date(iso), "d MMM");

/** Who recorded it, the reader as "you". */
export function byWords(by: { id: string | null; name: string } | null, me: string | null): string | null {
  if (!by) return null;
  return by.id !== null && by.id === me ? "you" : by.name;
}

/** "Raised 8 Dec on Teams": the latest raise, as the pill says it. */
export function raisedPill(raise: RequestRaise): string {
  return `Raised ${dayOf(raise.at)} ${HOW_WORDS[raise.how]}`;
}

/** "Raised 4 Dec at a meeting, by you · 11 Dec on Teams, by you": every raise, oldest first, as a request's row says it. */
export function raisesLine(raises: readonly RequestRaise[], me: string | null): string {
  const sorted = [...raises].sort((a, b) => a.at.localeCompare(b.at));
  return `Raised ${sorted.map((r) => `${dayOf(r.at)} ${HOW_WORDS[r.how]}${byWords(r.by, me) ? `, by ${byWords(r.by, me)}` : ""}`).join(" · ")}`;
}

/** The answer that stands last: what a closed request's pill and block say, or a partial answer on an open one. */
export function latestAnswer(events: RequestEvents | undefined): RequestAnswer | null {
  if (!events) return null;
  return standingAnswers(events.answers).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)).at(-1) ?? null;
}

/** "Answered 16 Dec on Teams, by Hannah Webb": an answer's source line. */
export function answeredLine(a: RequestAnswer): string {
  return `${a.fullness === "no" ? "Said no" : a.fullness === "part" ? "Answered in part" : "Answered"} ${dayOf(a.at)} ${HOW_WORDS[a.how]}, by ${a.saidBy}`;
}

/** History's rows for raises and answers, each with what it was and who recorded it: newest first is the caller's to sort. */
export function eventRows(events: RequestEvents, me: string | null): { at: string; what: string; by: string | null }[] {
  const corrected = new Set(events.answers.flatMap((a) => (a.corrects ? [a.corrects] : [])));
  return [
    ...events.raises.map((r) => ({ at: r.at, what: `Raised ${HOW_WORDS[r.how]}`, by: byWords(r.by, me) ? `by ${byWords(r.by, me)}` : null })),
    ...events.answers.map((a) => ({
      at: a.recordedAt,
      what: `${a.corrects ? "Corrected: " : ""}${a.fullness === "no" ? "They said no" : a.fullness === "part" ? "Answered in part" : "Answered"} ${HOW_WORDS[a.how]}${corrected.has(a.id) ? " (since corrected)" : ""}`,
      by: `${a.saidBy}${byWords(a.by, me) ? ` · recorded by ${byWords(a.by, me)}` : ""}`,
    })),
  ];
}

/** A team person's role as a line names it after their name: "Dev Patel, tech lead", an all-capital role ("DPO") as written. */
export function roleWords(role: string): string {
  return role === role.toUpperCase() ? role : role.charAt(0).toLowerCase() + role.slice(1);
}
