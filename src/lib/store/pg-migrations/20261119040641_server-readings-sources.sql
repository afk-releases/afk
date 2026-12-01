-- AFK-4277. The store's work by who sent it, per hour and install: each hub
-- process adds to its own server_readings row, each minute, what its pool's
-- dispatcher (store/dispatch.ts, bySource) counted since its last write, for
-- people's requests, the line's calls (runners, cell and Mac agents, the MCP,
-- git, scripts) and the server's own work outside any request (clocks,
-- sweeps, kept reads refreshed off a look).
-- - `*_sent` counts the dispatcher's hand-outs, a transaction as one, so it
--   is not route timings' statements, which count a transaction's own.
-- - `*_waited` and `*_wait_ms`: those that queued for a connection, and
--   their wait from queueing to hand-out, booked at hand-out.
-- - `*_held_ms`: connection-ms, each connection's time from leaving idle to
--   being idle again, booked to the source of the statement that took it
--   once it is idle again. The lease's own connection (aside.ts) is outside
--   all of them.
-- - `store_pool` is the pool's size, so held ms reads as a share of the hour
--   (store_pool * 3,600,000) once AFK_PG_POOL changes.
-- Bigint and nullable with no default (rule 2.3): the release before writes
-- rows without them, which read as not counted rather than as nothing sent,
-- and an hour of waits behind a wedged pool can pass integer's range.
-- Expand-only.
ALTER TABLE server_readings
  ADD COLUMN store_pool        integer,
  ADD COLUMN person_sent       bigint,
  ADD COLUMN person_waited     bigint,
  ADD COLUMN person_wait_ms    bigint,
  ADD COLUMN person_held_ms    bigint,
  ADD COLUMN line_sent         bigint,
  ADD COLUMN line_waited       bigint,
  ADD COLUMN line_wait_ms      bigint,
  ADD COLUMN line_held_ms      bigint,
  ADD COLUMN server_sent       bigint,
  ADD COLUMN server_waited     bigint,
  ADD COLUMN server_wait_ms    bigint,
  ADD COLUMN server_held_ms    bigint;
