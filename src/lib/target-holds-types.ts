/**
 * What holds a delivery target, declared below `target-holds.ts` so the
 * delivery gate takes the type without reaching above itself (AFK-5216).
 */

export interface Hold {
  why: HoldWhy;
  /** The target it stands on: the one asked about, or another in its cluster (a `delivery` or a `card`, AFK-2419). */
  target: string;
  /** Who holds it: the session and its job where a session does, and the todo's ref where the row names one (a landing's). */
  by: { sessionId: string | null; job: string | null; ref: string | null };
  /** When it lifts by itself (the lander's grace), or null: it holds until what holds it ends. */
  until: string | null;
  /** The row that holds it: a delivery's, a tool call's or a landing's id, or the Ops policy's `deliver:` line for a policy hold. */
  id: string;
  /** The version a delivery, card or evaluation is at. */
  version: string | null;
  /** A card a person has accepted, waiting for its identical call to spend the Accept (AFK-2784): the one card that call goes over. */
  accepted?: boolean;
  /**
   * On a `card` hold, the Delivery item it waits on, unanswered (AFK-14846):
   * stored, by its id, or live in its asker's conversation. Absent on a
   * role's verdict, an accepted item and a Question naming the delivery.
   */
  item?: { stored: string } | { live: true };
  /** The hold in words, for a refusal or a reader. */
  says: string;
}

/** `policy` holds only a proposal (`proposed-deliveries.ts`, AFK-4854), never a delivery: the gate reads the policy itself. */
export type HoldWhy = "delivery" | "tool" | "card" | "evaluation" | "landing" | "lander" | "policy";
