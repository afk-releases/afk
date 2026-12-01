import type { Actor } from "./domain/jobs";

/**
 * How a session's work changed owner, declared below `owners.ts` so the
 * session manager takes the type without reaching back up to it (AFK-5216).
 */

/** How a change of owner came about, as its record and the session's note say. */
export type OwnerChange = { how: "reassigned"; by: Actor | null } | { how: "answered" };
