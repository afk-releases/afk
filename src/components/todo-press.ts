"use client";

import { useSyncExternalStore } from "react";

/**
 * The todos a close or a reopen is out on, by ref, with the act's word
 * (AFK-4707): Closing… or Reopening…, from the press until afk answers. One
 * store for the page rather than state in the menu, since a menu closes as it
 * is pressed and Plan's unmounts its items with it: every row that draws the
 * todo reads the word here, as a Plan row being moved reads *Moving…*, and a
 * second press on the same todo finds it taken.
 *
 * A press that fails leaves its line here in the word's place (AFK-11246),
 * `pressFailure`'s words, which every row that drew the word draws as
 * `role="alert"` until the next press on the todo.
 */
const pressed = new Map<string, string>();
const failures = new Map<string, string>();
const listeners = new Set<() => void>();

function tell(): void {
  for (const l of listeners) l();
}

/**
 * Mark a press out on a todo, clearing the last press's failure. Returns the
 * release, which takes the press's failure line where it failed, or null
 * where a press is already out on it: the second press sends nothing.
 */
export function pressTodo(ref: string, word: string): ((failure?: string | null) => void) | null {
  if (pressed.has(ref)) return null;
  pressed.set(ref, word);
  failures.delete(ref);
  tell();
  return (failure) => {
    pressed.delete(ref);
    if (failure) failures.set(ref, failure);
    tell();
  };
}

/** Set or clear a todo's failure line for a press that draws no word on it, as a start from its menu. */
export function failTodo(ref: string, failure: string | null): void {
  if (failure) failures.set(ref, failure);
  else failures.delete(ref);
  tell();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The act's word while a press is out on the todo, or null. */
export function useTodoPress(ref: string | undefined): string | null {
  return useSyncExternalStore(
    subscribe,
    () => (ref ? (pressed.get(ref) ?? null) : null),
    () => null,
  );
}

/** The last press's failure line on the todo, or null: none, or a press since. */
export function useTodoFailure(ref: string | undefined): string | null {
  return useSyncExternalStore(
    subscribe,
    () => (ref ? (failures.get(ref) ?? null) : null),
    () => null,
  );
}
