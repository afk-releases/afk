-- AFK-10866. An open ask's ticks: a JSON array of `AskTick` (step, its
-- words then, who and when), NULL where no step was ever ticked. And what
-- the last rewrite of its steps that cleared a tick did, an `AskTicksRewrite`,
-- the pane's info line. Both nullable and unread by the release before.
ALTER TABLE todos ADD COLUMN ask_ticks text;
ALTER TABLE todos ADD COLUMN ask_ticks_rewrite text;
