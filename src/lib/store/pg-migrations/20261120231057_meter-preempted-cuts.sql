-- AFK-7292. A model call cut on the pod's side is charged its request's
-- `max_tokens`, unless the scheduler preempted the pod within 10 s before
-- the cut, when it is charged a floor read from the gateway's own counts.
-- The preemption's record often reaches the hub after the cut's line, so a
-- row is priced again once both are in, from what the gateway read on it:
-- `asked_model`, the dearest Claude model the request body named, kept on
-- a row whose response named none, and `fast`, whether the request could
-- run in fast mode (null where the gateway didn't read it). Expanding: the
-- release before names every column it inserts and reads neither.
-- The seed (STEP_CODE, `repricePreemptedCuts` in meter-preempted.ts)
-- prices the rows since 9 Nov 2026 by that rule, which the Security lead
-- ruled may read a row from before `fast` as not fast, and lowers the
-- `metered at the gateway` spend rows written from them.
ALTER TABLE model_meter ADD COLUMN asked_model text;
ALTER TABLE model_meter ADD COLUMN fast boolean;
