-- A load run's report of the place's own release proof of the version it
-- runs (AFK-5519): `proof` is how it stood (passed, failed, running, or
-- unrun where it couldn't run), and `proof_todo` the todo it ran on, each
-- null where the run printed no proof line. The soak's proof line reads the
-- newest run's.
-- Expanding: two columns the release before neither reads nor writes. No
-- CHECK, which would hold the rows already there to a rule they never met:
-- the reader takes any other word as none (`soak-events.ts`).
ALTER TABLE soak_events
  ADD COLUMN proof text,
  ADD COLUMN proof_todo text;
