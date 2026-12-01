/**
 * An exploration's pill (AFK-185): the words it wears. Plain values, no
 * store, so the server's tool and route and the browser's pill all read the
 * same numbers. The colour it wears them in is the epic's own, stored on it —
 * `epic-colour.ts` (AFK-617).
 */

/** The most characters a label may have: one to three words, never a sentence. */
export const EXPLORATION_LABEL_MAX = 24;

/** A label as typed, trimmed, with empty meaning none: the pill reads the ref. */
export function normalizeExplorationLabel(raw: string): string | null {
  const label = raw.trim();
  return label === "" ? null : label;
}
