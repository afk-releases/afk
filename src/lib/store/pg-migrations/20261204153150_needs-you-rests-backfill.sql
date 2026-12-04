-- AFK-13014. The needs_you rests of the days before `needs_you_rests` was
-- made, copied from `session_events` outside any transaction a day at a time
-- (`backfillNeedsYouRests`, registered in STEP_CODE), so the 30 days the ops
-- manager's tab reads hold every such rest from this step's first boot.
-- Nothing else.
SELECT 1;
