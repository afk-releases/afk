import type { TodoRevive } from "./domain/activity";
import type { ListedTodo } from "./domain/todos";
import { restAtLabel } from "./rest";
import { PARKED_AFTER } from "./transcript";
import { waitLabel } from "./wait-kinds";

/**
 * The words of the press that revives a todo's Do (AFK-11146), as the
 * todo's page, the pane beside the Todos list and the Activity pane draw
 * it: one set, so the three can't disagree.
 */
export const REVIVE_LABEL = "Revive";
export const REVIVING = "Reviving…";

const BOTH = "Start a fresh Do in ⋯ begins a new one.";

/**
 * The Revive press's title, by what ended the Do it revives: its wait or
 * its rest, afk's park, a person's End, a restart, any other end; on a
 * paused cell, that the press goes past the pause. A wait on a person's act
 * names whose as `whose` gives it (`waitWhose`, AFK-13961).
 */
export function reviveTitle(
  todo: Pick<ListedTodo, "ref" | "waitOn" | "restAt">,
  revive: TodoRevive,
  pausedCell: string | null = null,
  { now = Date.now(), whose }: { now?: number; whose?: string } = {},
): string {
  if (pausedCell) return `${pausedCell} is paused. Revive resumes this Do anyway.`;
  return (TITLES[revive.why] as Titled<TodoRevive["why"]>)(todo, revive as never, now, whose);
}

type Titled<K extends TodoRevive["why"]> = (todo: Pick<ListedTodo, "ref" | "waitOn" | "restAt">, revive: Extract<TodoRevive, { why: K }>, now: number, whose?: string) => string;

/** Each end's title, as the todo's body tables them: a wait's and a rest's resume it "now". */
const TITLES: { [K in TodoRevive["why"]]: Titled<K> } = {
  wait: (todo, _, __, whose) => `The Do is parked waiting on ${todo.waitOn ? waitLabel(todo.waitOn, whose) : "the wait"}. Revive resumes that conversation now; ${BOTH}`,
  rest: (todo, _, now) => `The Do is resting until ${todo.restAt ? restAtLabel(todo.restAt, now) : "the hour"}. Revive resumes that conversation now; ${BOTH}`,
  parked: (_, revive) => `afk parked the Do ${PARKED_AFTER[revive.parked]}. Revive resumes that conversation; ${BOTH}`,
  ended: (_, revive) => `${revive.by ?? "A person"} ended the Do. Revive resumes that conversation; ${BOTH}`,
  restart: () => `afk restarted and didn't bring the Do back. Revive resumes that conversation; ${BOTH}`,
  other: (todo) => `The Do ended without closing ${todo.ref}. Revive resumes that conversation; ${BOTH}`,
};

/** The press's failure line, as its alert opens. */
export function reviveFailure(ref: string): string {
  return `Could not revive ${ref}`;
}

/** Start's title on a todo on Activity whose Do can't be resumed (AFK-11146). */
export const START_FRESH_TITLE = "No Do on it can be resumed, so Start begins a new Do session on it.";

/** ⋯'s Start a fresh Do, where the press reads Revive (AFK-11146). */
export const FRESH_DO_LABEL = "Start a fresh Do";

export function freshDoTitle(ref: string): string {
  return `Begins a new Do on ${ref}. The parked Do won't come back, and the transcript keeps the conversation readable.`;
}

/** What the page says where a pressed Revive found its Do couldn't be resumed, and a fresh one started. */
export function unresumedLine(ref: string): string {
  return `The parked Do couldn't be resumed, so a new Do started on ${ref}`;
}
