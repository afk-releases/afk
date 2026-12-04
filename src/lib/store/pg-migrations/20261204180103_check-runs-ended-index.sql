-- AFK-8894. Metrics' read of today's check runs seeks the last hours' runs
-- by their end, through an index on `ended_at AT TIME ZONE 'UTC'`, a key
-- only that read names, so the reads of finished windows keep their scan.
-- It is built `CONCURRENTLY` outside any transaction (`endedRunsIndex`,
-- registered in STEP_CODE), so no write to `check_runs` waits on the build.
-- Nothing else, and nothing the release before reads or writes, changes.
SELECT 1;
