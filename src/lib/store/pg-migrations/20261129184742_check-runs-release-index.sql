-- AFK-11878. The chain's `check` gate seeks a check's runs at a few
-- commits with no landing behind them, through a partial index of those
-- rows rather than every landing's run of the check. It is built
-- `CONCURRENTLY` outside any transaction (`releaseRunsIndex`, registered in
-- STEP_CODE), so no write to `check_runs` waits on the build. Nothing else,
-- and nothing the release before reads or writes, changes.
SELECT 1;
