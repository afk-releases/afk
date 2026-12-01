import guardrails from "../src/lib/guardrails/vitest.config.mts";

// The guardrail guards' own config (AFK-9262) with the moved clock's setup,
// for the `clock-skew` check (AFK-11142): that config sits on a listed path
// and runs no setup file, so a run of it can't move the clock, and the root
// vitest.config.mts holds none of its files. As the root config does, it
// loads src/test-moved-clock.ts only where AFK_CLOCK_SHIFT_MS is set, so the
// check's zone runs, which leave it unset, run the guards unmoved. Its root
// is the guardrail config's, the repo's, so the setup path is from there.
export default {
  ...guardrails,
  test: { ...guardrails.test, setupFiles: process.env.AFK_CLOCK_SHIFT_MS ? ["./src/test-moved-clock.ts"] : [] },
};
