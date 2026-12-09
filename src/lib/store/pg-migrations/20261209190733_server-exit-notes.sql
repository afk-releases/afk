-- Why the process before ended, where it left a note in its pod as it
-- exited (AFK-13589): a hub leader that lost its lease, or a stop that ran
-- out its hold or couldn't give the lease up, writes its cause, the line it
-- logged and when, and the next process in the pod carries them onto its
-- rows beside the end it found (`exit-note.ts`, `UncleanEnd.exitNote`).
-- Expanding: columns the release before neither reads nor writes, null on
-- its rows, which the readers take as no note.
ALTER TABLE server_readings
  ADD COLUMN unclean_exit_cause text,
  ADD COLUMN unclean_exit_reason text,
  ADD COLUMN unclean_exit_at timestamptz;
