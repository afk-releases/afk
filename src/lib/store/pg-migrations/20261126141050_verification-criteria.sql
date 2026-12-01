-- AFK-10641. A Do's criteria map, kept on the Verify round it asked for:
-- one entry per numbered acceptance criterion, `{ n, shownBy, atBase }`,
-- which the change record shows under the proof; the Verify's brief never
-- quotes it. A round asked before this
-- step, or on a todo with no numbered criteria, keeps an empty map, and the
-- release before writes rows that take the default.
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS criteria jsonb NOT NULL DEFAULT '[]'::jsonb;
