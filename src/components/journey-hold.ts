"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { TodoJourney } from "@/lib/domain/todo-journey";

/**
 * The todos a pane's act has just moved, by id, with when afk answered the
 * act (`writtenAt`, AFK-3494). A look at a todo's journey just after a write
 * answers with Plan's kept reading as it stood, so until a journey answer
 * read at or after the act comes back, its line draws neither where the
 * order put it nor when it starts: only what the todo itself says, as Plan
 * holds a move until a read begun after it lands (AFK-1597). One store for
 * the page, as the press words are (`todo-press.ts`), since the act and the
 * line are drawn apart.
 */
const holds = new Map<string, string>();
const listeners = new Set<() => void>();

/** How often a held line asks again: a refresh that changes nothing nudges nobody. */
export const HOLD_READ_MS = 1000;
/** How long a line is held at most, past which it draws whatever the journey says. */
export const HOLD_MAX_MS = 15_000;

function tell(): void {
  for (const l of listeners) l();
}

/** Hold the todo's line from an act afk answered at `writtenAt`; an answer without one holds nothing. */
export function holdJourney(todoId: string, writtenAt: unknown): void {
  if (typeof writtenAt !== "string") return;
  const was = holds.get(todoId);
  if (was && was >= writtenAt) return;
  holds.set(todoId, writtenAt);
  tell();
}

/** Let the line go, unless a later act has held it since. */
export function releaseJourney(todoId: string, writtenAt: string): void {
  if (holds.get(todoId) !== writtenAt) return;
  holds.delete(todoId);
  tell();
}

/**
 * Hold the todo's line from a write's answer, where afk took the write and
 * said when: what each act that moves where it stands, or when it starts,
 * hands its answer to. Returns the answer, for the act to read on.
 */
export function holdAfter<T extends { ok: boolean; data: unknown }>(todo: { id: string }, answer: T): T {
  if (answer.ok) holdJourney(todo.id, (answer.data as { writtenAt?: unknown } | null)?.writtenAt);
  return answer;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Whether a journey answer was read before the act holding the line: none yet counts as before. */
export function journeyHeld(journey: Pick<TodoJourney, "readAt"> | null, writtenAt: string | null): boolean {
  if (writtenAt === null) return false;
  if (!journey) return true;
  // A server from before AFK-3494 says no time: nothing to hold against.
  return journey.readAt !== undefined && journey.readAt < writtenAt;
}

/**
 * Whether the todo's line is held, asking the journey again while it is
 * and letting go once an answer read after the act lands, or `HOLD_MAX_MS`
 * has gone.
 */
export function useJourneyHold(todoId: string, journey: Pick<TodoJourney, "readAt"> | null, refresh: () => Promise<unknown>): boolean {
  const writtenAt = useSyncExternalStore(
    subscribe,
    () => holds.get(todoId) ?? null,
    () => null,
  );
  const held = journeyHeld(journey, writtenAt);
  useEffect(() => {
    if (writtenAt === null) return;
    if (!held) return releaseJourney(todoId, writtenAt);
    void refresh();
    const again = setInterval(() => void refresh(), HOLD_READ_MS);
    const end = setTimeout(() => releaseJourney(todoId, writtenAt), HOLD_MAX_MS);
    return () => {
      clearInterval(again);
      clearTimeout(end);
    };
  }, [todoId, writtenAt, held, refresh]);
  return held;
}
