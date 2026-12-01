-- AFK-7169. From 9 Nov 2026 the gateway's meter charged every stream that
-- ended with no stop reason at its request's `max_tokens`, the gateway's own
-- cuts among them, and the spend meter's sweep wrote those charges into
-- `spend` as rows labelled `metered at the gateway`. This step changes no
-- shape: its seed (STEP_CODE, `repriceCutStreams` in meter-reprice.ts)
-- prices those `model_meter` rows again by the rule `meterRowOf` now
-- follows, takes the difference off `model_meter_hours`, and cuts each
-- session's metered rows to what its ledger is now short of.
SELECT 1;
