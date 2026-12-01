-- AFK-2750. The places the accessibility check's legs have yet to read: a
-- leg stops starting places once its budget is spent, and the next leg reads
-- these, so no place is read unsettled because the walk ran out. Empty once
-- the read is whole, which is what the release before always recorded.
ALTER TABLE a11y_checks ADD COLUMN places_left jsonb NOT NULL DEFAULT '[]'::jsonb;
