-- AFK-7713. How long each process a hub server starts holds its thread:
-- libuv's fork copies the page tables of the whole server, so the hold grows
-- with its memory. spawn-holds.ts times the synchronous spawn from Node's
-- tracing:child_process.spawn channel and server-readings.ts writes the
-- minute's tallies here: an hour's row per holder, role, caller (lander,
-- route, behind, clock:<name>, other) and command, the file name run alone,
-- never its arguments or environment. Pruned with server_readings after 30
-- days. A table of its own, since a caller column on server_readings would
-- change the key the release before upserts on (Verification standard 2.3).
-- Expand-only: a new table.
CREATE TABLE spawn_readings (
  hour         timestamptz(3) NOT NULL,
  holder       text NOT NULL,
  role         text NOT NULL,
  caller       text NOT NULL,
  command      text NOT NULL,
  spawns       integer NOT NULL,
  hold_ms      double precision NOT NULL,
  hold_max_ms  double precision NOT NULL,
  PRIMARY KEY (hour, holder, role, caller, command)
);
