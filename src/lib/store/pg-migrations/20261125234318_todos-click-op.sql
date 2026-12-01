-- An ask may carry a click op (AFK-10219, decision 10 of the click ops plan):
-- an act afk does once a person in the group it needs approves it, stated by
-- its effect, reach, undo, platform, account and hosts, with its approval
-- once given. JSON, as ask_steps is; null on every other todo.
ALTER TABLE todos ADD COLUMN click_op text;
