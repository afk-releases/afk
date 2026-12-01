-- AFK-3287. A told landing-speed flag is told again at most once a day while
-- its last day is still past what it is judged against. `told_value` is the
-- week's figure at the latest tell; `told_before_*` the tell before it, so
-- the words name it and a re-tell whose words never arrive puts it back.
-- Only added: the release before never reads or writes them.
ALTER TABLE landing_flags
  ADD COLUMN told_value double precision,
  ADD COLUMN told_before_role text,
  ADD COLUMN told_before_at timestamptz,
  ADD COLUMN told_before_value double precision;
