"use client";

import { createContext, useContext } from "react";

/**
 * Whether the Inbox pane drawing this is one the reader only reads
 * (AFK-13843): an item in their Others' that isn't addressed to them. The
 * line says who can act on it in place of the presses it hides, and is null
 * where the reader can act, as everywhere outside such a pane.
 */
const ReadOnlyLine = createContext<string | null>(null);

export const InboxReadOnly = ReadOnlyLine.Provider;

/** The read-only line where this is drawn in a pane the reader only reads, else null. */
export function useInboxReadOnly(): string | null {
  return useContext(ReadOnlyLine);
}

/** What a read-only pane says in place of its presses (AFK-13843). */
export function readOnlyLine(why: string | undefined): string {
  return `${why ?? "It waits on someone else"}. You can read it here; only they can act on it.`;
}
