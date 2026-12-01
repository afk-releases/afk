-- AFK-10638. Claude resets in hand: the full resets Anthropic has granted a
-- subscription and its holder hasn't used, recorded by hand on Settings ›
-- Model accounts, with the last London day they can be used ('YYYY-MM-DD',
-- null while none is held) and when that record was saved. The meter guard
-- counts each as one more week of room until that day starts. reset_used_at
-- is when afk last read one used: the reading refresh's own weekly reading
-- falling back with its reset time unchanged.
--
-- limit_readings.by_refresh marks a reading the reading refresh's own turn
-- took (AFK-2755), which alone may read a reset used: a session's reading can
-- be stored against the wrong account (AFK-6299).
--
-- Additive: the release before neither reads nor writes any of them, and the
-- defaults read as no resets and a session's reading.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS resets_held integer NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS resets_until text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS resets_recorded_at timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS reset_used_at timestamptz;
ALTER TABLE limit_readings ADD COLUMN IF NOT EXISTS by_refresh boolean NOT NULL DEFAULT false;
