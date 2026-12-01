-- AFK-3329. The tech lead's decision on a check-time landing flag: for each
-- file dominating the check, push its tests down, make its fixtures cheaper,
-- add capacity, or nothing with its reason; the date by which the figure will
-- be back under target; and the session that decided, and when. A new spell
-- drops it, as it drops the told stamp.
-- Only added: the release before never reads or writes them.
ALTER TABLE landing_flags
  ADD COLUMN decision jsonb,
  ADD COLUMN back_by text,
  ADD COLUMN decided_by text,
  ADD COLUMN decided_at timestamptz;
