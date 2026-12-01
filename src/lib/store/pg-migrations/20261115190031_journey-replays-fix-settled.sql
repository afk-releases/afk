-- AFK-7101. A round on a staging step settles the step's fix todo once: a
-- refused round adds its line or files the todo, a passed one closes it.
-- Two callers settle it (the replays clock's tick and the attempt that ends
-- the round), so `fix_settled_at` stamps the claim on the attempt that ended
-- the round, taken with `UPDATE … WHERE fix_settled_at IS NULL` before the
-- todo is written, and cleared where the write failed.
-- Expanding: a new nullable column the release before neither reads nor
-- writes.
ALTER TABLE journey_replays ADD COLUMN fix_settled_at timestamptz(3);
