import type { TeamProposalState } from "./teams";

/**
 * How each settling of a team proposal reads as the presser's answer in the
 * asking session's transcript (AFK-14771). A leaf of its own (AFK-14849), so
 * the transcript, which most of the suite loads, takes it without loading
 * `teams.ts`, whose changes would then run that much of the suite.
 */
export const SETTLED_WORDS: Record<Exclude<TeamProposalState, "open">, string> = { added: "Added as proposed", changed: "Added as changed", not_added: "Not added" };
