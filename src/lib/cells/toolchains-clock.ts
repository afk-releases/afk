import type { ClockSpec } from "../clock";
import { cellRunsSessions } from "./sessions";
import { TOOLCHAIN_SWEEP_MS, cellToolchainsTick } from "./toolchains";

/**
 * The cells' toolchains sweep, above `toolchains.ts` and `sessions.ts`, so
 * it hands the sweep whether a cell runs sessions without the toolchains
 * loading the sessions they build for (AFK-5217).
 */

/** On a hub: build each product's toolchain where its cell runs sessions, every {@link TOOLCHAIN_SWEEP_MS}, from two minutes after boot. */
export const cellToolchainsClock: ClockSpec = {
  name: "cells' toolchains sweep",
  everyMs: TOOLCHAIN_SWEEP_MS,
  first: 2 * 60_000,
  on: "hub",
  tick: async () => {
    await cellToolchainsTick(cellRunsSessions);
  },
};
