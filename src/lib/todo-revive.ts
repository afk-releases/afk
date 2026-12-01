import { newestDoEnds } from "./store/bound/sessions";
import type { TodoSessionSummary } from "./domain/sessions";
import type { ListedTodo } from "./domain/todos";
import type { NewestDoEnd, ParkedWhy, TodoRevive } from "./domain/activity";

const PARKED_WHYS: Record<ParkedWhy, true> = { stalled: true, asking: true, waiting: true, refused: true };

/** Open and on Activity: a todo whose Start revives its newest Do wherever that Do can be resumed (AFK-11146). */
export function revivesOnStart(todo: Pick<ListedTodo, "state" | "onActivityAt">): boolean {
  return todo.state === "open" && todo.onActivityAt !== null;
}

/**
 * What Start on this todo would revive (AFK-11146), or null where it starts
 * a fresh Do: on a todo on Activity with nothing running, its newest Do
 * wherever it can be resumed, whatever ended it. Which of the Revive press's
 * titles it reads: its wait or its rest, afk's park and why, a person's End
 * and who, a restart afk didn't bring it back from (its boot reconcile
 * ending it `by: afk` with no park mark, or an error after its last end),
 * and any other end. Pure: `newest` is its newest Do as `newestDoEnds`
 * reads it, `live` whether a session is live on the todo. A Do's row is
 * resumable by its handle alone, since `do` is no retired job.
 */
export function reviveOf(
  todo: Pick<ListedTodo, "state" | "onActivityAt" | "waitOn" | "restAt">,
  newest: Omit<NewestDoEnd, "sessionId"> | undefined,
  live: boolean,
): TodoRevive | null {
  const resumable = !live && !!newest?.cliSessionId;
  if (!resumable) return null;
  if (!revivesOnStart(todo)) return null;
  return todo.waitOn ? { why: "wait" } : todo.restAt ? { why: "rest" } : endedBy(newest);
}

/** What ended a Do with no wait or rest standing, by its last `session_ended` and any error after it. */
function endedBy(end: Omit<NewestDoEnd, "sessionId">): TodoRevive {
  // No end, an error after it, or afk's boot reconcile with no park mark: a restart.
  if (!end.ended || end.errored) return { why: "restart" };
  if (end.by === "you") return { why: "ended", by: end.byPerson };
  if (end.by !== "afk" && end.by !== null) return { why: "other" };
  return end.parked && end.parked in PARKED_WHYS ? { why: "parked", parked: end.parked as ParkedWhy } : { why: "restart" };
}

/**
 * Todo ref → what its Start would revive (AFK-11146), for these todos: one
 * statement over the open ones on Activity with nothing live on them
 * (`sessions`, the live map's), reading each one's newest Do row and its
 * end, and none where the list holds no such todo.
 */
export async function todoRevivesFor(
  todos: ListedTodo[],
  sessions: Record<string, TodoSessionSummary>,
): Promise<Record<string, TodoRevive>> {
  const parked = todos.filter((t) => revivesOnStart(t) && !sessions[t.ref]);
  if (parked.length === 0) return {};
  const ends = await newestDoEnds(parked.map((t) => t.id));
  const out: Record<string, TodoRevive> = {};
  for (const t of parked) {
    const revive = reviveOf(t, ends[t.id], false);
    if (revive) out[t.ref] = revive;
  }
  return out;
}
