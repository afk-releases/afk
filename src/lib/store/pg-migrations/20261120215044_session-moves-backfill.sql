-- AFK-5795. The status moves of the days before `session_moves` was made,
-- copied from `session_events` outside any transaction a day at a time
-- (`backfillSessionMoves`, registered in STEP_CODE), so the 16 days the
-- averages read hold every move from this step's first boot. Nothing else.
SELECT 1;
