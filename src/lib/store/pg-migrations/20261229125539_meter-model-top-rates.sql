-- AFK-8850. A model call cut on the pod's side that an act of afk's
-- explains takes AFK-7292's floor on three more models, whose top output
-- rates the Security lead accepted: claude-sonnet-5-5 at 280 tokens a
-- second, claude-haiku-5-5 at 460 and claude-opus-5-6 at 200
-- (TOP_OUTPUT_RATES in gateway/meter.ts). No change to the store's shape.
-- The seed (STEP_CODE, `repricePreemptedCuts` in meter-preempted.ts)
-- prices those models' rows since 9 Nov 2026 by that rule, never raising
-- one, and lowers the `metered at the gateway` spend rows written from
-- them; the Opus 5.5 rows AFK-8849's step priced are already right.
SELECT 1;
