import { BY_PLATFORM } from "./domain/todos";
import { listTodosDue, surfaceTodo } from "./store/bound/products";
import type { Todo } from "./domain/todos";
import { notifyTodoSurfaced } from "./push";
import { dayKey } from "./board-calendar";
import type { ClockSpec } from "./clock";

/**
 * The clock that turns a scheduled todo back into work (AFK-153).
 *
 * The second thing in afk whose truth changes on a clock alone, after the
 * sweep that retires Done cards (ADR 0004), and built the same way: a timer
 * that applies one rule and writes, so the row is right within a tick whether
 * or not anybody is looking. That matters more here than there. A todo nobody
 * can see until its day is exactly the one nobody will open a page to find.
 */

/**
 * How often the sweep looks for a day that has come. Five minutes, the Done
 * sweep's cadence: a todo surfacing a few minutes after midnight costs
 * nothing, and there is no moment anybody is watching for it.
 */
export const SURFACE_SWEEP_MS = 5 * 60 * 1000;

/**
 * Surface every todo whose day has come: clear its day, which leaves it in
 * its filing place, and send one push for it. Returns what surfaced.
 *
 * Each todo surfaces only while it is still open and scheduled for the day
 * the read found (`surfaceTodo`, AFK-654), and is pushed only when that
 * write landed: a todo rescheduled, surfaced by hand or closed since the
 * read stays as it is and pushes nothing, and two ticks never both push
 * one todo. The push is fire-and-forget. `notify` is a parameter so the
 * suite can see the pushes without a device.
 */
export async function surfaceDueTodos(
  now: Date = new Date(),
  notify: typeof notifyTodoSurfaced = notifyTodoSurfaced,
): Promise<Todo[]> {
  const today = dayKey(now);
  const surfaced: Todo[] = [];
  for (const due of await listTodosDue(today)) {
    const todo = await surfaceTodo(BY_PLATFORM, due.id, due.surfacesOn!);
    if (!todo) continue;
    surfaced.push(todo);
    void notify(todo, due.surfacesOn!, today);
  }
  return surfaced;
}

/**
 * The sweep's clock, started from `instrumentation.ts` as the server comes
 * up — not on a first request, as the Done sweep is, because a day that came
 * while the platform was down should surface when it is back, with or
 * without a browser. Its first tick runs within seconds for the same reason.
 */
export const surfaceClock: ClockSpec = {
  name: "surface sweep",
  everyMs: SURFACE_SWEEP_MS,
  tick: () => surfaceDueTodos(),
};
