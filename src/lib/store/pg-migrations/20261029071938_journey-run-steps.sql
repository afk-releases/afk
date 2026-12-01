-- A journey's steps and its flaky test's fix todo, kept on its run at
-- landing (AFK-3504). `steps` is the JSON array of its test's top-level named
-- steps (Playwright's `test.step` titles) in that run's last attempt, null
-- where its report carries none or the test didn't run; a journey's page
-- lists those of its newest run on main. `fix_ref` is the ref of the todo
-- that took the sighting of its test where it passed only on a retry
-- (AFK-3086), null otherwise; the page links it while that todo is open.
-- Expanding: two nullable columns the release before neither reads nor
-- writes.
ALTER TABLE journey_runs ADD COLUMN steps jsonb;
ALTER TABLE journey_runs ADD COLUMN fix_ref text;
