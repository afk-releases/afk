-- A signed document's first draft as an amendment that creates its document
-- (AFK-3547, P1 of AFK-3531's plan): 1 where it does, its old_string empty
-- and its new_string the whole draft, so its Accept inserts the document
-- rather than editing one. Expanding: a column the release before neither
-- reads nor writes, defaulting to an edit.
ALTER TABLE policy_amendments ADD COLUMN creates integer NOT NULL DEFAULT 0;
