import type { Todo, TodoActor } from "../domain/todos";
import { supersedeAsk } from "../store/bound/todo-writes";
import type { AskSuperseded } from "../store/ask-teams";

/**
 * An Ask closed as superseded by a request (AFK-14303): what close_todo's
 * `superseded_by` does in place of a plain close. In one store transaction
 * (`supersedeAsk` in `store/needs.ts`), the work waiting on the Ask comes to
 * need the request instead, since a need closed won't do is never met; the
 * Ask keeps the request's ref and its team's name, so History reads
 * "Superseded by ACME-160, a request to Payments platform" whatever becomes
 * of the team; and it closes won't do.
 */

/** The line an Ask closed as superseded reads. */
export function supersededLine(s: AskSuperseded): string {
  return `Superseded by ${s.requestRef}, a request to ${s.team}`;
}

/** Close the Ask as superseded where close_todo names `superseded_by`, and hand back the closed Ask; null where it names none, for a plain close. */
export async function closeSuperseded(
  ask: Todo,
  asked: { superseded_by?: string; reopen?: boolean; outcome?: "done" | "wont_do" },
  by: TodoActor | null,
  closedBy: string | null,
): Promise<Todo | null> {
  const requestRef = asked.superseded_by?.trim();
  if (!requestRef) return null;
  if (asked.reopen) throw new Error("superseded_by closes an ask, so it never goes with reopen: true");
  if (ask.hold !== "ask") throw new Error(`superseded_by closes an open ask, and ${ask.ref} is not one`);
  if (asked.outcome === "done") throw new Error("an ask superseded by a request closes won't do, never done: call close_todo again with outcome wont_do, or without outcome");
  return (await supersedeAsk({ askId: ask.id, requestRef, by, closedBy, line: (s) => `${supersededLine(s)}.` })).todo;
}
