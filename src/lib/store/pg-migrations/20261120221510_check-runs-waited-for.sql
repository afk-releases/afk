-- AFK-2484: what a check run's last wait was for, kept once it runs, so
-- `land` says whether its wait was for room in its cell (or for a Mac) or for
-- the checks it needs. `waits_for` is cleared as the run's clock restarts
-- (`restartCheckRunClock`), which now copies it here first.
--
-- NULL where the run never waited, and for every run before this.
-- Expand-only: the release before neither reads nor writes it.
ALTER TABLE check_runs ADD COLUMN waited_for text;
