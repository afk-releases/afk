-- AFK-13045. Amendments a role names to be accepted together, and the
-- decision they carry. `accept_with` holds the ids of the other trust todos
-- whose waiting amendments this one is accepted with, as a JSON array, so a
-- link outlives the redraft that replaces a row; the Inbox draws every
-- waiting amendment linked either way as one item, and one Accept writes
-- them all or none. `decision` is the earlier decision it carries, as JSON:
-- `{"kind":"plan","id":<document id>}` or `{"kind":"answer","id":<stored
-- question id>}`, null where it names none, which the Inbox shows as a new
-- decision. `answered_with` holds, once a set is answered, the ids of the
-- other amendments answered with it, so its History row names the set; null
-- on one answered alone. Expanding: the release before neither reads nor
-- writes them.
ALTER TABLE policy_amendments ADD COLUMN accept_with text NOT NULL DEFAULT '[]';
ALTER TABLE policy_amendments ADD COLUMN decision text;
ALTER TABLE policy_amendments ADD COLUMN answered_with text;
