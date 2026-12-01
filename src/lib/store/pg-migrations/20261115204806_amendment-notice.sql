-- A notice (AFK-7227): a Security standard change the Security lead filed as
-- narrowing, which afk's judge found only narrows, written at once with no
-- Accept. notice_at is when it was written; notice_judged the judge's line;
-- notice_before and notice_after the lines it changed, with one line either
-- side, as they read before and after, which Undo swaps back while the
-- standard still holds notice_after once; notice_opened_at when anyone first
-- opened it, so History reads "1 new" until then. undone_* record a person's
-- Undo: when, who, their reason, and the version it wrote. All null on every
-- other amendment. Expanding: columns the release before neither reads nor
-- writes.
ALTER TABLE policy_amendments ADD COLUMN notice_at timestamptz(3);
ALTER TABLE policy_amendments ADD COLUMN notice_judged text;
ALTER TABLE policy_amendments ADD COLUMN notice_before text;
ALTER TABLE policy_amendments ADD COLUMN notice_after text;
ALTER TABLE policy_amendments ADD COLUMN notice_opened_at timestamptz(3);
ALTER TABLE policy_amendments ADD COLUMN undone_at timestamptz(3);
ALTER TABLE policy_amendments ADD COLUMN undone_by_person_id text;
ALTER TABLE policy_amendments ADD COLUMN undone_by_person_name text;
ALTER TABLE policy_amendments ADD COLUMN undone_note text;
ALTER TABLE policy_amendments ADD COLUMN undone_version integer;
