-- AFK-7713. The calls the server's exec relay runs in its place: how many,
-- and the server's own time on each (the send, and the handling of each reply
-- the relay sends back), beside the forks the server still makes itself, in
-- the same hour's row of each caller's command. Columns of their own, so the
-- key the release before upserts on stays as it is (Verification standard
-- 2.3), and a row it writes reads 0 relayed.
-- Expand-only: new columns with defaults.
ALTER TABLE spawn_readings
  ADD COLUMN relayed         integer NOT NULL DEFAULT 0,
  ADD COLUMN relayed_ms      double precision NOT NULL DEFAULT 0,
  ADD COLUMN relayed_max_ms  double precision NOT NULL DEFAULT 0;
