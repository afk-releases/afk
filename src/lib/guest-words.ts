/**
 * Words a Guest's pages and the cards that name one share (AFK-14304), as
 * AFK-14150's plan writes them: kept apart from `guests.ts`, which the
 * server alone loads, so the client's components read the same spelling.
 */

/** How a Guest named before their first sign-in reads on People and the team's record. */
export const NOT_SIGNED_IN = "hasn't signed in yet";

/** How the team's record marks a person row a Guest stands for. */
export const GUEST_IN_AFK = "Guest in afk";
