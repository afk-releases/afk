-- AFK-11279. How many files hold a finding at main, kept with each daily
-- reading of a repo (`code_health_readings`, AFK-11278), so Metrics' Code
-- health section can say how many sit untouched where no file past a limit
-- changed in the 28 days. NULL on a reading kept before this step, which the
-- section reads as not counted.
--
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE code_health_readings ADD COLUMN files_with_findings integer;
