-- AFK-2910. A todo's place is when it was filed: a Roadmap row's todos start
-- oldest filed first, and nothing reads or writes todos.rank any more. The
-- release before still reads it, and still writes it on every todo it files,
-- so the column stays until every place runs past this release, when a step
-- of its own drops it. A default rather than a dropped NOT NULL: a todo this
-- release files gets 0, so the release before, serving the store during a
-- roll or after a rollback, never reads a null rank. Expanding: a column
-- gaining a default takes nothing from the release before.
ALTER TABLE todos ALTER COLUMN rank SET DEFAULT 0;
