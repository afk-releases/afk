-- A whole run of a named check at a release's commit (AFK-11878): the
-- chain's `check` gate starts it at evaluation, with no landing. Kind
-- `release` is that run, handed no changed-paths list; kind `listed` is a
-- run with no landing that was handed one, which the gate never reads as
-- whole. `failed_files` keeps the test files a red run's report failed,
-- `incident` the ref of the incident afk filed or added a line to for it,
-- and `told_at` when afk told the tech lead of the third run the line lost
-- at its commit, so neither is told twice.
--
-- Expanding: the release before writes neither new kind and reads none of
-- the new columns.
ALTER TABLE check_runs DROP CONSTRAINT check_runs_kind_check;
ALTER TABLE check_runs ADD CONSTRAINT check_runs_kind_check
  CHECK (kind IN ('land', 'schedule', 'release', 'listed'));
ALTER TABLE check_runs ADD COLUMN failed_files jsonb;
ALTER TABLE check_runs ADD COLUMN incident text;
ALTER TABLE check_runs ADD COLUMN told_at timestamptz(3);
