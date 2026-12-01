-- AFK-9860. What was told and not yet heard, by the session it was told to:
-- the few rows `markHeard` marks each time that session's runner begins a
-- request, and `untellUnheard` puts back at a loss, read through partial
-- indexes of those rows. Built `CONCURRENTLY` outside any transaction
-- (`unheardIndexes`, registered in STEP_CODE), so no write to
-- `deferred_questions` or `do_messages` waits on the build. It runs after
-- the step that adds `told_to` and `heard_at`, since a step's outside work
-- runs before its SQL. Nothing else, and nothing the release before reads or
-- writes, changes.
SELECT 1;
