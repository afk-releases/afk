-- When the train took a superseded release out of its cell's Zot (AFK-7309):
-- its manifests and blobs deleted, so Install now can no longer prepare it.
-- Null on every release still there, and on every row written before.
ALTER TABLE release_builds ADD COLUMN dropped_at timestamptz(3);
