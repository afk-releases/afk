-- AFK-8849. A model call cut on the pod's side takes AFK-7292's floor from
-- the gateway's own counts after two more acts of afk's the hub records,
-- on the Security lead's ruling: the hub taking the session's process
-- (`process_taken`, the cut 0 to 10 s after it), and a hub restart (a
-- `runner_lost` read as the runner dying 0 to 5 min after a hub server
-- started as leader, the cut 0 to 120 s after it). Each row priced so
-- keeps the act that chose it, `floored_by` (the event's type) and
-- `floored_at` (its time), as the ruling asked. Expanding: the release
-- before names every column it writes and reads neither.
-- The seed (STEP_CODE, `repricePreemptedCuts` in meter-preempted.ts)
-- prices the rows since 9 Nov 2026 by that rule, never raising one, and
-- lowers the `metered at the gateway` spend rows written from them.
ALTER TABLE model_meter ADD COLUMN floored_by text;
ALTER TABLE model_meter ADD COLUMN floored_at timestamptz;
