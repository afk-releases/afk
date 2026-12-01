-- A device-code run whose pod afk asked its cell to remove, and couldn't
-- reach the cell to ask (AFK-11329): the run ends all the same, so its
-- gateway variant goes, and this mark stays until the cell takes the stop.
-- A new start on its click op and each boot's takeover send it again.
--
-- Expanding: a new column the release before neither reads nor writes,
-- which its inserts fill from the default.
ALTER TABLE click_op_runs ADD COLUMN stop_unsent boolean NOT NULL DEFAULT false;
