import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import type { Todo, ListedTodo } from "./domain/todos";

/**
 * The icebox: open intent that is not work now, and has no day to become it
 * (AFK-201).
 *
 * A mark, not a state — `todos.iced_at` read beside `state`, as a schedule is
 * `surfaces_on` (`scheduled.ts`). Pure and store-free, because the board and
 * the pane in the browser and the tools and the briefing on the server all read
 * it the same way. The write is `setTodoIced`, and nothing but a human's hand
 * reaches it: icing is triage.
 */

/** Whether this todo is in the icebox — open, with the mark. */
export function isIced(todo: Pick<ListedTodo, "state" | "icedAt">): boolean {
  return todo.state === "open" && todo.icedAt !== null;
}

/**
 * "6 days" — how long a todo has been iced, in the app's one relative-time
 * vocabulary (ADR 0001: date-fns strict, never "about").
 */
export function icedFor(icedAt: string, now: Date = new Date()): string {
  return formatDistanceStrict(new Date(icedAt), now);
}
