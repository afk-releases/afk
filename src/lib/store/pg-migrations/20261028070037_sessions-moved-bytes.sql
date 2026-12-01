-- AFK-2624. A cell session moved for memory (evicted, or OOM-killed at its
-- limit) comes back asking more, and keeps asking it for the rest of its
-- life: what it asks, in bytes, read by each later dispatch of the session.
-- Null where nothing has moved it, so it asks its job's size.
ALTER TABLE sessions ADD COLUMN moved_bytes bigint;
