-- AFK-5508. A Do's own environment is a pinned copy that follows its branch:
-- `follows` names the branch on afk's remote, `s/<ref>/<branch>`, whose head
-- the copy is redeployed at each time it moves. NULL on every other row: a
-- copy pinned to one commit, integration, and every row from before.
-- `created_at` is when the row was first made, which a redeploy keeps, so a
-- copy's clock ends it at its maximum age whatever it redeployed since. NULL
-- on every row from before, which the clock reads by its `started_at`.
ALTER TABLE environments ADD COLUMN follows text;
ALTER TABLE environments ADD COLUMN created_at timestamptz(3);
