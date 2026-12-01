/*
 * The kill switch's refusal, as a gate throws it and a route reads it, apart
 * from `kill-switch.ts`, so a reader tells it apart without loading the
 * switch (AFK-8853).
 */

/** Thrown where a gate refuses on the switch, so a route can say 409 rather than 500. */
export class KillSwitchRefused extends Error {
  readonly killSwitch = true;
}

/** Whether `e` is the switch's refusal, from whichever copy of this module threw it. */
export function isKillSwitchRefused(e: unknown): e is KillSwitchRefused {
  return !!e && typeof e === "object" && (e as { killSwitch?: unknown }).killSwitch === true;
}
