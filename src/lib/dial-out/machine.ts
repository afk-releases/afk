/**
 * Whether the gate took a request's caller for a machine (AFK-2214): the
 * decider `cells/http.ts`'s `personOnly` keeps machines off the kill switch
 * and the cells' routes by, and the Mac pool's routes by. A module of its own
 * so `.afk/guardrails.yaml` holds it without holding `guard.ts`, the dial-in
 * routes' shared plumbing (AFK-1371).
 */

/** Whether the gate took the caller for a machine: a session's runner, a Mac's agent, a cell's, or one joining. */
export function isMachine(who: string | null): boolean {
  return !!who && (/^(runner|mac|cell):/.test(who) || who === "joining");
}
