import { differenceInDays } from "date-fns/differenceInDays";
import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import type { Todo, ListedTodo } from "./domain/todos";
import { isIced } from "./icebox";
import { isScheduled } from "./scheduled";

/**
 * A todo's age on Backlog (AFK-220, ADR 0027): how long since a human last
 * placed it or changed its text — the later of `rankedAt` and `updatedAt`.
 *
 * Pure and store-free, as `icebox.ts` and `scheduled.ts` are, so the row, the
 * strip and the sweep's confirm all read it the same way.
 */

/** Past this many days a todo is stale: its age turns to a warning, and the sweep offers it. */
export const STALE_AFTER_DAYS = 8 * 7;

type Aged = Pick<ListedTodo, "state" | "rankedAt" | "updatedAt" | "icedAt" | "surfacesOn">;

/** When a human last touched it: the later of a placing and an edit. */
export function touchedAt(todo: Pick<ListedTodo, "rankedAt" | "updatedAt">): string {
  // Both are the store's own ISO-8601 UTC stamps, so the strings order as the times do.
  return todo.rankedAt > todo.updatedAt ? todo.rankedAt : todo.updatedAt;
}

/**
 * Whether the row reads an age at all: an open todo that is neither iced nor
 * scheduled, since those carry a mark of their own.
 */
export function showsAge(todo: Aged): boolean {
  return todo.state === "open" && !isIced(todo) && !isScheduled(todo);
}

/** "3 days", "2 months" — in the app's one relative-time vocabulary (ADR 0001). */
export function ageOf(todo: Pick<ListedTodo, "rankedAt" | "updatedAt">, now: Date = new Date()): string {
  return formatDistanceStrict(new Date(touchedAt(todo)), now);
}

/** Whether it has sat untouched for `STALE_AFTER_DAYS` or more. */
export function isStale(todo: Aged, now: Date = new Date()): boolean {
  return (
    showsAge(todo) &&
    differenceInDays(now, new Date(touchedAt(todo))) >= STALE_AFTER_DAYS
  );
}
