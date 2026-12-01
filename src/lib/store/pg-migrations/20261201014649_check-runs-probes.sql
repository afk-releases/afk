-- The search for the landing that broke a red release run (AFK-11882):
-- each probe is a `listed` run handed the failing test files, and
-- `probe_of` names the red release run whose search it served, so a search
-- a restart cut off reads the probes it already ran rather than running
-- them again. `searched_at` is when the search a red release run owes
-- ended, whatever it found, so the release gate's sweep resumes only the
-- searches still owed.
--
-- Expanding: the release before writes neither column and reads none.
ALTER TABLE check_runs ADD COLUMN probe_of text;
ALTER TABLE check_runs ADD COLUMN searched_at timestamptz(3);
