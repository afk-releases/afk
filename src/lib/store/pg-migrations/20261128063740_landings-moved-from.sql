-- AFK-11423. The main a landing fast-forwarded from, written in the same
-- write as `landed_sha`, so a life of it after afk restarts can put main back
-- where the git of record refuses its push. NULL wherever `landed_sha` is,
-- and on every row kept before this step, which a resumed landing reads as
-- not known.
--
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE landings ADD COLUMN moved_from text;
