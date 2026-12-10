-- Why the process before a hub server in its pod ended (AFK-6322), as the
-- server that found it ended with no stop mark read it from its own pod: the
-- container's lastState.terminated (exit code, reason, signal, finishedAt),
-- and its previous log's newest lines, redacted and masked when written, at
-- most 20 lines and 4 KB (AFK-13592), so the cause outlives the pod. They go
-- with the row at server_readings' 30 days.
-- Expanding: columns the release before neither reads nor writes, null on
-- its rows, which the readers take as unread.
ALTER TABLE server_readings
  ADD COLUMN unclean_term_code integer,
  ADD COLUMN unclean_term_reason text,
  ADD COLUMN unclean_term_signal integer,
  ADD COLUMN unclean_term_at timestamptz(3),
  ADD COLUMN unclean_last_lines jsonb;
