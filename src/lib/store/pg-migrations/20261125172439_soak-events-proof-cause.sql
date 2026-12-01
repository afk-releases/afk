-- Why a load run's reported release proof couldn't run (AFK-10322): `spent`
-- where the place's day's proofs were spent, `cap` where the proof's key
-- reached its spend limit; null where the run said nothing of it, and on a
-- proof that ran. The soak's proof line names it.
-- Expanding: a column the release before neither reads nor writes. No CHECK,
-- which would hold the rows already there to a rule they never met: the
-- reader takes any other word as none (`soak-events.ts`).
ALTER TABLE soak_events
  ADD COLUMN proof_cause text;
