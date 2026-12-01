import { durationWords } from "./cells/start-watch";
import type { DeferredQuestion } from "./domain/cards";
import type { RoleJob } from "./domain/jobs";
import { roleStartBackAt, theRole, type RoleStarts } from "./role-start-failures";

/**
 * The words of the Inbox's alert for a product role that can't start
 * (AFK-12149), a platform alert from afk (the UX standard's *A platform
 * alert is from afk*). The title, subject and snippet, which a push carries
 * to a device service outside afk, name the role, the product and the count
 * alone; the error's cut first line sits in the body. Each state the alert
 * can be in before it lifts has words of its own, read at each read: the
 * backoff running, its next try due, and a person's fix letting the next
 * start try at once.
 */

const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
function count(n: number): string {
  return NUMBERS[n] ?? String(n);
}
function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface RoleStartAlertWords {
  title: string;
  subject: string;
  snippet: string;
  body: string[];
}

/**
 * The alert's words for `r` at `now`: `dos`, the refs of the Dos waiting on
 * the role's answers, and `verdicts`, what it owes a verdict on.
 */
export function roleStartAlertWords(
  r: Pick<RoleStarts, "job" | "told" | "failures" | "failedAt" | "why" | "sessionRef">,
  product: string,
  waiting: { dos: string[]; verdicts: string[] },
  now = Date.now(),
): RoleStartAlertWords {
  const role = theRole(r.job);
  const subject = `${capital(role)} on ${product} can't start`;
  const backAt = roleStartBackAt(r, now);
  const next =
    backAt !== null
      ? `afk starts it again only after a backoff, a minute doubling to an hour: the next try is in ${durationWords(backAt - now)}.`
      : r.failedAt === null
        ? "Since the last one, a fix let the next start try at once, and no session has reached a first turn yet."
        : "The backoff has run, so the next wake that needs the role starts it.";
  const body = [
    `${capital(count(r.told))} sessions of ${role} on ${product} in a row ended before their first turn. ${next}`,
    ...(r.why ? ["The last failure's first line:", r.why] : []),
    ...(r.sessionRef ? [`The whole error is on ${r.sessionRef}.`] : []),
    ...(waiting.dos.length > 0 ? [`Dos waiting on an answer: ${waiting.dos.join(", ")}.`] : []),
    ...(waiting.verdicts.length > 0 ? [`Waiting on a verdict: ${waiting.verdicts.join("; ")}.`] : []),
    `Once you fix what the start needs, such as a credential on the Credentials card of ${product} or of the client, the next start tries at once.`,
    `This leaves the Inbox once a session of ${role} reaches a first turn, or ${role} is switched off.`,
  ];
  return { title: subject, subject, snippet: `${capital(count(r.told))} starts in a row failed.`, body };
}

/** What marks a Do's line as the alert's, so only that line is put back. */
export const CANT_START = "can't start";

/** The line of a Do parked on a role that can't start: who it waits on, why, and what for. */
export function cantStartLine(job: RoleJob, product: string, rows: Pick<DeferredQuestion, "header" | "question">[]): string {
  const named = rows.map((q) => q.header ?? q.question).join("; ");
  return `${theRole(job)} ${CANT_START}, and ${product}'s Admins are told; its answer to: ${named}`.slice(0, 200);
}

/** The line `parkOnHeld` writes, put back when the role comes up. */
export function answerLine(job: RoleJob, rows: Pick<DeferredQuestion, "header" | "question">[]): string {
  return `${theRole(job)}'s answer to: ${rows.map((q) => q.header ?? q.question).join("; ")}`.slice(0, 200);
}
