-- AFK-14540. The Inbox item a stored question sits in, where it is not its
-- asker's own: a question another session of the same role re-placed joins
-- the item of the question it replaces while that item still lists another
-- (`joinReplaced` in inbox-replaces.ts). Written once, at the withdrawal
-- that names it; null on every other question, whose item is its asker's
-- (`askerKey`). Expanding: a nullable column the release before neither
-- reads nor writes.
ALTER TABLE deferred_questions ADD COLUMN item_key text;
