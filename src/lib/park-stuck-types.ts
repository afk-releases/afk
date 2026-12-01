/**
 * What the park-stuck reading judges a parked Do by, declared below
 * `park-stuck.ts` so the Delivery lead that gathers them takes the type
 * without reaching above itself (AFK-5216).
 */

/** What is known of one card on Activity, read before it is judged. */
export interface ParkFacts {
  /** A session is live on it: in somebody's hands, so nothing is judged. */
  live: boolean;
  /**
   * Its questions still out, each with whom it is held for (null: the
   * user's) and, beside it in `heldOn`, the other product whose role that
   * is (AFK-2383; null: its own), and answers its Do is still to hear.
   */
  out: { heldFor: readonly (string | null)[]; heldOn?: readonly (string | null)[]; untold: number };
  /** When its run of clock rests began, and when its event wait was written (null where the release before wrote it). */
  restSince: string | null;
  waitSetAt: string | null;
  /** Why its delivery wait can never be met, or null: `subjectGone` fills it and `occurrenceGone` alike, and `impossibleWait` reads each only for its own kind of wait. */
  deliveryGone: string | null;
  /** Why its health wait can never be met — its URL answers without a `commit` (AFK-2733), or nothing but a 4xx for half an hour (AFK-10049) — or null. */
  healthNever: string | null;
  /** Why its install wait can never be met: its commit is none afk's history holds (AFK-11130). */
  installNever: string | null;
  /** Why its occurrence wait can never be met: the target, repo, alert source or route of afk's it names is gone (AFK-11802). */
  occurrenceGone?: string | null;
  /** Why the session its origin wait's questions are held for can no longer answer them, or null. */
  originGone: string | null;
  /** Why its todo or needs wait can never be met: a linked todo it waits on stands for an issue deleted or moved out of reach (AFK-2656). */
  issueGone?: string | null;
  /** The roles on on its product. */
  rolesOn: readonly string[];
  /** The roles on on each other product a question of it is held for a role of (AFK-2383). */
  rolesOnElsewhere?: ReadonlyMap<string, readonly string[]>;
  /** A change held for the Security lead's verdict (AFK-2863), which a guardrail wait waits on, and a sitting or card wait from before it too. */
  guardrailOwed: boolean;
}
