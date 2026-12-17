-- AFK-14295. A request is a fourth kind of hold beside an ask, a trust todo
-- and a linked todo: what work needs from a team outside afk, filed by a
-- session through `file_request`. `request` carries its team, its kind, the
-- need, why, what we already know with sources, a hard date the team set,
-- the unmanaged product it is about, the linked todo that raised it in that
-- product's tracker, and how it closed. Null on every other todo.
-- Expanding: a widened CHECK and a new nullable column. Nothing writes
-- 'request' before this release, so no older row holds it, and the release
-- before reads none until this one files.
ALTER TABLE todos DROP CONSTRAINT IF EXISTS todos_hold_check;
ALTER TABLE todos ADD CONSTRAINT todos_hold_check CHECK (hold IS NULL OR hold IN ('ask','trust','issue','request'));
ALTER TABLE todos ADD COLUMN request jsonb;
