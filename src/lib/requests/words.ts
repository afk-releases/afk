import { format } from "date-fns/format";
import { HOW_WORDS, type AnswerHow, type AnswerSource, type MergedFrom, type RequestAnswer, type RequestEvents, type RequestRaise } from "../domain/requests";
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

/** How an answer came, as a line says it: "on Teams", or "elsewhere" for one a tidy found (AFK-14298) whose source a reader lacks. */
export const answerHowWords = (how: AnswerHow): string => (how === "elsewhere" ? "elsewhere" : (HOW_WORDS[how] ?? how));

/**
 * Where a tidy found an answer (AFK-14298), as the reader's cut leaves it:
 * "the document Refund policy" or "a document you can't open"; "ACME-9",
 * "a request on Billing" to the team's holder, or "a request on a product
 * you can't see".
 */
export function sourceWords(source: AnswerSource): string {
  if (source.kind === "doc") return source.title !== null ? `the document ${source.title}` : "a document you can't open";
  if (source.ref !== null) return source.ref;
  return source.productName !== null ? `a request on ${source.productName}` : "a request on a product you can't see";
}

/** "afk, tidying for the 18 Dec conversation": who recorded an answer a tidy found (AFK-14298). */
export const tidiedWords = (source: AnswerSource): string => `afk, tidying for the ${dayOf(source.tidiedFor)} conversation`;

/** "Answered 16 Dec on Teams, by Hannah Webb", or "Answered in the document Refund policy" for one a tidy found: an answer's source line. */
export function answeredLine(a: RequestAnswer): string {
  const word = a.fullness === "no" ? "Said no" : a.fullness === "part" ? "Answered in part" : "Answered";
  if (a.how === "elsewhere" && a.source) return `${word} in ${sourceWords(a.source)}`;
  return `${word} ${dayOf(a.at)} ${answerHowWords(a.how)}, by ${a.saidBy}`;
}

/** Who recorded an answer, the reader as "you": a tidy's names afk and the conversation it tidied for (AFK-14298). */
export function recordedBy(a: RequestAnswer, me: string | null): string | null {
  if (a.how === "elsewhere" && a.source) return tidiedWords(a.source);
  return byWords(a.by, me);
}

/** History's rows for raises and answers, each with what it was and who recorded it: newest first is the caller's to sort. */
export function eventRows(events: RequestEvents, me: string | null): { at: string; what: string; by: string | null }[] {
  const corrected = new Set(events.answers.flatMap((a) => (a.corrects ? [a.corrects] : [])));
  return [
    ...events.raises.map((r) => ({ at: r.at, what: `Raised ${HOW_WORDS[r.how]}`, by: byWords(r.by, me) ? `by ${byWords(r.by, me)}` : null })),
    ...events.answers.map((a) => ({ at: a.recordedAt, what: answerWhat(a, corrected.has(a.id)), by: answerBy(a, me) })),
  ];
}

/** What an answer's History row says it was: "Corrected: Answered in part on Teams (since corrected)", or where a tidy found it. */
function answerWhat(a: RequestAnswer, corrected: boolean): string {
  const word = a.fullness === "no" ? "They said no" : a.fullness === "part" ? "Answered in part" : "Answered";
  const how = a.how === "elsewhere" && a.source ? `in ${sourceWords(a.source)}` : answerHowWords(a.how);
  return `${a.corrects ? "Corrected: " : ""}${word} ${how}${corrected ? " (since corrected)" : ""}`;
}

/** Who an answer's History row names: who said it and who recorded it, or afk and the conversation a tidy was for. */
function answerBy(a: RequestAnswer, me: string | null): string {
  if (a.how === "elsewhere") return `by ${recordedBy(a, me)}`;
  const by = byWords(a.by, me);
  return `${a.saidBy}${by ? ` · recorded by ${by}` : ""}`;
}

/**
 * "Merged from ACME-12 (Billing)": the requests a tidy merged into one
 * (AFK-14298), each as the reader may name it, and those they can't counted.
 */
export function mergedWords(merged: MergedFrom): string {
  const named = merged.named.map((n) => (n.ref ? `${n.ref}${n.productName ? ` (${n.productName})` : ""}` : `a request on ${n.productName}`));
  const hidden = merged.hidden > 0 ? [`${merged.hidden} ${merged.hidden === 1 ? "request" : "requests"} on a product you can't see`] : [];
  return `Merged from ${[...named, ...hidden].join(", ")}`;
}

/** A team person's role as a line names it after their name: "Dev Patel, tech lead", an all-capital role ("DPO") as written. */
export function roleWords(role: string): string {
  return role === role.toUpperCase() ? role : role.charAt(0).toLowerCase() + role.slice(1);
}
