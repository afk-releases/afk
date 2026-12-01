import type { KillSwitchAct } from "./domain/delivery-chains";

/**
 * Whether the kill switch is engaged (AFK-1062, ADR 0092): the newest act
 * read from its row, below `kill-switch.ts`, so the cells and the gateway's
 * orders that refuse under it never load the switch, which reaches them to
 * stop the line (AFK-5217). Guardrail code, as the switch is;
 * `kill-switch.ts` re-exports it.
 */

export async function latestAct(): Promise<KillSwitchAct | null> {
  const { latestKillSwitchAct } = await import("./store/bound/kill-switch");
  return latestKillSwitchAct();
}

/** The engagement in force, or null where the switch is released (or was never thrown). */
export async function killSwitchEngaged(): Promise<KillSwitchAct | null> {
  const a = await latestAct();
  return a?.act === "engage" ? a : null;
}
