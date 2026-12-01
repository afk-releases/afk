-- AFK-5387: whether a cell's agent places check pods on a checks pool of
-- their own (the chart's `checks.pool`, AFK-4739), as its last hello said.
-- The lander takes a repo's landings by room only in such a cell. Its hello
-- writes it every time, so an agent that predates it (or one rolled back)
-- reads as no pool, and its trains take one landing at a time, or the
-- repo's `depth:`. NULL on a row no hello has written since. Expand-only:
-- the release before neither reads nor writes it.
ALTER TABLE cells ADD COLUMN checks_pool boolean;
