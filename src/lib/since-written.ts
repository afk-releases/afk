import { todoTextAsWrittenBy } from "./store/bound/todo-history";
import { lineDiff } from "./text-diff";
import type { Todo } from "./domain/todos";
import type { SinceWritten } from "./preambles";

/** How much of one field's diff the routed message carries (AFK-10918), as `read_todo`'s history cuts one. */
export const SINCE_WRITTEN_MAX = 4000;

/**
 * What changed in a todo since one session last wrote it (AFK-10918): each
 * of its title, body and done-when that differs now from that session's
 * last write, as a line diff, so an origin weighing a loose end sees what
 * a Do's plan terms or closing body added to the words it remembers.
 * Undefined where the session never filed the todo or wrote one of them,
 * such as a role's stand-in, which meets the todo fresh and reads it.
 */
export async function sinceWrittenBy(todo: Pick<Todo, "id" | "title" | "body" | "acceptance">, sessionId: string): Promise<SinceWritten | undefined> {
  const written = await todoTextAsWrittenBy(todo.id, sessionId);
  if (!written) return undefined;
  const changes = [
    fieldChange("title", written.title, todo.title),
    fieldChange("body", written.body, todo.body),
    fieldChange("done-when", written.acceptance, todo.acceptance),
  ];
  return { changes: changes.filter((c) => c !== null) };
}

type Change = SinceWritten["changes"][number];

/** One field's line diff from what the session wrote to what it holds now, or null where the two are the same. */
function fieldChange(field: Change["field"], then: string | null, now: string | null): Change | null {
  const [a, b] = [then ?? "", now ?? ""];
  if (a === b) return null;
  const whole = lineDiff(a, b, Number.POSITIVE_INFINITY);
  return { field, diff: lineDiff(a, b, SINCE_WRITTEN_MAX), cut: whole.length > SINCE_WRITTEN_MAX };
}
