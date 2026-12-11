-- The person a stored question is for (AFK-13842): `ask_questions`' `to`,
-- resolved as it was asked, who may answer it without owning the work and
-- whose Inbox it reaches. Null where it names nobody, as every row written
-- before this step does.
-- Expanding: columns the release before neither reads nor writes.
ALTER TABLE deferred_questions ADD COLUMN to_person_id text;
ALTER TABLE deferred_questions ADD COLUMN to_person_name text;
