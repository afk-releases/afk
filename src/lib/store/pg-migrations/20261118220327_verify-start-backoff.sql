-- AFK-4781. A Verify round or a release Verify whose session never came up
-- was queued again with no count, so the sweep started it on every tick: in
-- an outage where every start fails, a round a minute each. Each row now
-- keeps its own failed starts, as a todo keeps a Do's (`start_failed_at`,
-- `start_failed_why`, `start_failures`), and the sweeps leave a row queued
-- until `startBackoffMs` has run since its last failure. A new round is a
-- new row, so it starts with none.
-- Expanding: new columns with defaults the release before neither reads nor writes.
ALTER TABLE verifications
  ADD COLUMN start_failed_at  timestamptz(3),
  ADD COLUMN start_failed_why text,
  ADD COLUMN start_failures   integer NOT NULL DEFAULT 0;
ALTER TABLE range_reviews
  ADD COLUMN start_failed_at  timestamptz(3),
  ADD COLUMN start_failed_why text,
  ADD COLUMN start_failures   integer NOT NULL DEFAULT 0;
