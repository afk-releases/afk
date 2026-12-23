import type { Actor } from "./jobs";

/*
 * Whom a team is with, as an assign's `from` names it (AFK-14974): a leaf
 * of its own, so the store's roles area and the Team's pane take it
 * without the rest of the teams domain.
 */

/** Whom a team is with (AFK-14974): its holder, or a holder named before sign-in under `holderKey`'s id; null for nobody. */
export type HolderNow = Actor | null;

/** A holder named before sign-in, by the id an assign's `from` names it with: `pending:<entry id>`. */
export const holderKey = (named: { pendingId: string }): string => `pending:${named.pendingId}`;

/** Whether a holder's id is `holderKey`'s: one named before sign-in, who has no face in afk yet. */
export const isNamedKey = (id: string): boolean => id.startsWith("pending:");

/** A press on a team's holder made on a read that no longer stands (AFK-14974): whom the team is with now. */
export class HolderMoved extends Error {
  readonly now: HolderNow;
  constructor(now: HolderNow) {
    super("The team's holder changed since it was read.");
    this.now = now;
  }
}
