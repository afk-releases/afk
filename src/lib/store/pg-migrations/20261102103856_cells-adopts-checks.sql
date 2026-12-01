-- AFK-4042: whether a cell's agent joins a check it still runs when a hub
-- that restarted asks again, as its last hello said. Its hello writes it
-- every time, so an agent that predates it (or one rolled back) reads as
-- no, and the hub asks it no adopt. NULL on a row no hello has written since.
-- Expand-only: the release before neither reads nor writes it.
ALTER TABLE cells ADD COLUMN adopts_checks boolean;
