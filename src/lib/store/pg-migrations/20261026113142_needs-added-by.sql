-- AFK-2904. Who added each need, and when, written once when the edge is
-- made: the session that wrote it, or the person, as todos record their
-- filer. `created_at` is no record of that, since a Do's park re-dates an
-- edge standing (`parkTodoNeed`). An edge made before this keeps its
-- `created_at` as when it was added, and has no adder. Expanding: the
-- release before neither reads nor writes these, and its inserts take the
-- default.
ALTER TABLE todo_needs
  ADD COLUMN added_at timestamptz(3),
  ADD COLUMN added_by_session_id text,
  ADD COLUMN added_by_person_id text,
  ADD COLUMN added_by_person_name text;
UPDATE todo_needs SET added_at = created_at;
ALTER TABLE todo_needs
  ALTER COLUMN added_at SET DEFAULT statement_timestamp(),
  ALTER COLUMN added_at SET NOT NULL;
