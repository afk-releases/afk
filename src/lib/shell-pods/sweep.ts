import type { ClockSpec } from "../clock";
import { freshenCuts, sweep } from "./shells";

/** How often a hub deletes the shell pods that have ended (AFK-1124). */
const SWEEP_MS = 60_000;

/**
 * A hub's, where people have shell pods: once at boot, and every minute
 * after; a failure is logged and the next one tries again. Each tick also
 * makes the cut each wanted repo's next first checkout takes, once main or a
 * pin has moved (AFK-10830).
 */
export const shellPodClock: ClockSpec = {
  name: "shell pod sweep",
  everyMs: SWEEP_MS,
  first: "now",
  on: "hub",
  enabled: () => !!process.env.AFK_SHELL_IMAGE,
  tick: async () => {
    await sweep();
    await freshenCuts();
  },
};
