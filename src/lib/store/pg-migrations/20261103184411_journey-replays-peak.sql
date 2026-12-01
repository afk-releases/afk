-- The most memory a replay's pod held (AFK-4230): the highest `[afk] memory
-- peak:` line a replay from a cell said, in bytes, so a kill near its
-- `copy: memory:` limit can be told from one well below it. Null where no
-- line came back, and for every replay that ran on a Mac.
-- Expanding: a new nullable column the release before neither reads nor writes.
ALTER TABLE journey_replays ADD COLUMN peak_bytes bigint;
