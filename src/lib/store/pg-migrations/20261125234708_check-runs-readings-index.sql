-- AFK-10240. read_readings seeks the few check runs that kept readings, by
-- check and end, through a partial index of those rows rather than every
-- run the board has kept. It is built `CONCURRENTLY` outside any transaction
-- (`checkReadingsIndex`, registered in STEP_CODE), so no write to
-- `check_runs` waits on the build. It runs after the step that adds the
-- columns, since a step's outside work runs before its SQL. Nothing else,
-- and nothing the release before reads or writes, changes.
SELECT 1;
