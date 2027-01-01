import type { DeferredQuestion } from "./domain/cards";
import { liveSessions } from "./live-sessions";
import { deferredAnswersToldTo } from "./store/bound/deferred-questions";
import { callToldSince } from "./store/bound/sessions";

/**
 * Which answers told to a Do it has yet to read (AFK-15345, AFK-15354): in a
 * message its engine has not taken, which for Kiro is any message until its
 * next turn. Read by `wait_for`, which writes no wait over one, and by a
 * turn's end, which parks no Do before the turn that reads it.
 */

/**
 * Whether what settled this held row was told into its asker's own
 * `ask_questions` call since (AFK-9860), by `callToldSince`'s record: what
 * spends the row for a batch asked again (`settledFor`).
 */
export function toldIntoCall(row: DeferredQuestion, toldSince: ReadonlyMap<string, number>): boolean {
  return row.answeredAt !== null && Date.parse(row.answeredAt) <= (toldSince.get(row.question) ?? -1);
}

/** What a role, or the session its questions sat with, has settled that a Do has yet to read. */
export interface HeldUnread {
  /** Held rows settled in a message it has not read: an answer, a forward, or a command placed. */
  unread: DeferredQuestion[];
  /**
   * Questions settled with no message to say so, which its next
   * `ask_questions` call returns: a call returns one answer, and keeps the
   * rest (`keptForNextCall` in `grill.ts`).
   */
  kept: string[];
}

/**
 * What the Do `to` has yet to read of what was held for it. A row its own
 * call returned is read, though with no call named, as on Kiro, `heardAt`
 * stays null until its next turn. One told into the call but kept for the
 * next is not: it is in a message where the row was told before the call
 * took it, and otherwise the next call alone has it.
 */
export async function heldUnread(todoId: string, to: string): Promise<HeldUnread> {
  return await heldUnreadOf(await deferredAnswersToldTo(todoId, to), to);
}

async function heldUnreadOf(told: readonly DeferredQuestion[], to: string): Promise<HeldUnread> {
  const kept = liveSessions.live.get(to)?.keptForNextCall ?? [];
  const unheard = told.filter((q) => q.heldFor && !q.heardAt);
  if (unheard.length === 0) return { unread: [], kept: [...kept] };
  const since = await callToldSince(to, unheard.map((q) => q.question));
  const unread = unheard.filter((q) => !toldIntoCall(q, since) || (kept.includes(q.question) && Date.parse(q.toldAt!) < since.get(q.question)!));
  return { unread, kept: kept.filter((question) => !unread.some((q) => q.question === question)) };
}

/** The user's answers told to the Do `to`, read or not: what a role or origin settled is `heldUnread`'s. */
export async function userAnswersToldTo(todoId: string, to: string): Promise<DeferredQuestion[]> {
  return (await deferredAnswersToldTo(todoId, to)).filter((q) => !q.heldFor);
}

/** Whether an answer of anyone's is in a message the Do `to` has not read. */
export async function hasUnreadAnswer(todoId: string, to: string): Promise<boolean> {
  const told = await deferredAnswersToldTo(todoId, to);
  return told.some((q) => !q.heldFor && !q.heardAt) || (await heldUnreadOf(told, to)).unread.length > 0;
}
