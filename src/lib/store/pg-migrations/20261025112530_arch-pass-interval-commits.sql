-- AFK-2561. Q9 holds afk to an architecture pass every 200 commits, and at
-- its pace no interval in days held that. A count beside the days makes the
-- pass due once the commits since its last stamp reach it. Expanding: the
-- release before neither reads nor writes it.
ALTER TABLE products ADD COLUMN arch_pass_interval_commits integer;
